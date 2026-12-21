//+------------------------------------------------------------------+
//| SMC_Account.mq5                                                  |
//| Mengirim data akun ke mt5-bridge.js v1.1 (HANYA BACA).           |
//| Tidak membuka, mengubah, atau menutup order.                     |
//| Dipakai oleh Capital Plan di index.html (penjaga harian, ekuitas)|
//+------------------------------------------------------------------+
#property copyright "SMC"
#property version   "1.30"
#property description "Kirim saldo, ekuitas, posisi, hasil trade hari ini dan spesifikasi simbol ke bridge lokal. Hanya baca."

input string BridgeUrl  = "http://127.0.0.1:8765"; // sama dengan SMC_Bridge
input string BridgeKey  = "";                      // Kunci EA dari jendela bridge (sama dengan SMC_Bridge)
input string SymbolList = "";                      // simbol yang dipantau, pisah koma, persis seperti Market Watch. Kosong = simbol chart ini
input int    SendSec    = 5;                       // interval kirim (detik)

string g_syms[];
int    g_ok   = 0;
string g_last = "mulai";

//--- utilitas -------------------------------------------------------
string Esc(const string s)
  {
   string r = s;
   StringReplace(r, "\\", "\\\\");
   StringReplace(r, "\"", "\\\"");
   StringReplace(r, "\r", " ");
   StringReplace(r, "\n", " ");
   StringReplace(r, "\t", " ");
   return r;
  }

string N(double v, int d = 2)
  {
   if(!MathIsValidNumber(v))
      v = 0.0;
   return DoubleToString(v, d);
  }

void ParseSyms()
  {
   string list = SymbolList;
   StringTrimLeft(list);
   StringTrimRight(list);
   if(list == "")
      list = _Symbol;
   string parts[];
   int n = StringSplit(list, ',', parts);
   ArrayResize(g_syms, 0);
   for(int i = 0; i < n; i++)
     {
      string s = parts[i];
      StringTrimLeft(s);
      StringTrimRight(s);
      if(s == "")
         continue;
      int k = ArraySize(g_syms);
      ArrayResize(g_syms, k + 1);
      g_syms[k] = s;
     }
  }

//--- isi JSON -------------------------------------------------------
string BuildBody()
  {
   datetime srv      = TimeTradeServer();
   long     off      = (long)(srv - TimeGMT());           // selisih server - UTC (detik)
   datetime dayStart = (datetime)(((long)srv / 86400) * 86400); // awal hari waktu server

   string b = "{\"off\":" + IntegerToString(off) + ",\"dayStart\":" + IntegerToString((long)dayStart);

   //--- akun
   ENUM_ACCOUNT_TRADE_MODE tm = (ENUM_ACCOUNT_TRADE_MODE)AccountInfoInteger(ACCOUNT_TRADE_MODE);
   string mode = (tm == ACCOUNT_TRADE_MODE_DEMO) ? "DEMO" : ((tm == ACCOUNT_TRADE_MODE_REAL) ? "REAL" : "CONTEST");
   b += ",\"account\":{\"login\":" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) + ",\"bal\":" + N(AccountInfoDouble(ACCOUNT_BALANCE))
        + ",\"eq\":" + N(AccountInfoDouble(ACCOUNT_EQUITY))
        + ",\"cur\":\"" + Esc(AccountInfoString(ACCOUNT_CURRENCY)) + "\""
        + ",\"mode\":\"" + mode + "\""
        + ",\"server\":\"" + Esc(AccountInfoString(ACCOUNT_SERVER)) + "\""
        + ",\"ml\":" + N(AccountInfoDouble(ACCOUNT_MARGIN_LEVEL)) + "}";

   //--- posisi terbuka
   b += ",\"positions\":[";
   int np = PositionsTotal();
   int cnt = 0;
   for(int i = 0; i < np && cnt < 50; i++)
     {
      string ps = PositionGetSymbol(i);
      if(ps == "")
         continue;
      if(cnt > 0)
         b += ",";
      long pt = PositionGetInteger(POSITION_TYPE);
      b += "{\"s\":\"" + Esc(ps) + "\",\"d\":" + (pt == POSITION_TYPE_BUY ? "1" : "-1")
           + ",\"v\":" + N(PositionGetDouble(POSITION_VOLUME), 2)
           + ",\"pl\":" + N(PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP)) + "}";
      cnt++;
     }
   b += "]";

   //--- trade yang ditutup hari ini (hasil bersih: profit + swap + komisi + fee)
   b += ",\"deals\":[";
   if(HistorySelect(dayStart, srv + 3600))
     {
      int nd = HistoryDealsTotal();
      ulong    tk[];
      long     pid[];
      long     en[];
      long     ty[];
      long     tt[];
      double   pr[];
      double   fe[];   // komisi + fee
      string   sy[];
      ArrayResize(tk, nd);
      ArrayResize(pid, nd);
      ArrayResize(en, nd);
      ArrayResize(ty, nd);
      ArrayResize(tt, nd);
      ArrayResize(pr, nd);
      ArrayResize(fe, nd);
      ArrayResize(sy, nd);
      for(int i = 0; i < nd; i++)
        {
         ulong t = HistoryDealGetTicket(i);
         tk[i]  = t;
         pid[i] = HistoryDealGetInteger(t, DEAL_POSITION_ID);
         en[i]  = HistoryDealGetInteger(t, DEAL_ENTRY);
         ty[i]  = HistoryDealGetInteger(t, DEAL_TYPE);
         tt[i]  = HistoryDealGetInteger(t, DEAL_TIME);
         pr[i]  = HistoryDealGetDouble(t, DEAL_PROFIT) + HistoryDealGetDouble(t, DEAL_SWAP);
         fe[i]  = HistoryDealGetDouble(t, DEAL_COMMISSION) + HistoryDealGetDouble(t, DEAL_FEE);
         sy[i]  = HistoryDealGetString(t, DEAL_SYMBOL);
        }
      int dc = 0;
      for(int i = 0; i < nd && dc < 300; i++)
        {
         if(ty[i] != DEAL_TYPE_BUY && ty[i] != DEAL_TYPE_SELL)
            continue;
         if(en[i] != DEAL_ENTRY_OUT && en[i] != DEAL_ENTRY_OUT_BY && en[i] != DEAL_ENTRY_INOUT)
            continue;
         double net = pr[i] + fe[i];
         for(int j = 0; j < nd; j++)       // komisi saat membuka (bila masuk di hari yang sama)
            if(j != i && pid[j] == pid[i] && en[j] == DEAL_ENTRY_IN)
               net += fe[j];
         if(dc > 0)
            b += ",";
         b += "{\"t\":" + IntegerToString(tt[i]) + ",\"s\":\"" + Esc(sy[i]) + "\",\"net\":" + N(net) + "}";
         dc++;
        }
     }
   b += "]";

   //--- spesifikasi simbol
   b += ",\"symbols\":[";
   int ns = ArraySize(g_syms);
   int sc = 0;
   for(int i = 0; i < ns; i++)
     {
      string s = g_syms[i];
      if(!SymbolSelect(s, true))
         continue;
      double ts = SymbolInfoDouble(s, SYMBOL_TRADE_TICK_SIZE);
      double tv = SymbolInfoDouble(s, SYMBOL_TRADE_TICK_VALUE_LOSS);   // sisi rugi
      if(tv <= 0)
         tv = SymbolInfoDouble(s, SYMBOL_TRADE_TICK_VALUE);
      double vmin  = SymbolInfoDouble(s, SYMBOL_VOLUME_MIN);
      double vstep = SymbolInfoDouble(s, SYMBOL_VOLUME_STEP);
      double mg = 0.0;
      double ask = SymbolInfoDouble(s, SYMBOL_ASK);
      if(ask > 0)
        {
         if(!OrderCalcMargin(ORDER_TYPE_BUY, s, 1.0, ask, mg))
            mg = 0.0;
        }
      string cm = EnumToString((ENUM_SYMBOL_CALC_MODE)SymbolInfoInteger(s, SYMBOL_TRADE_CALC_MODE));
      StringReplace(cm, "SYMBOL_CALC_MODE_", "");
      long ex = SymbolInfoInteger(s, SYMBOL_EXPIRATION_TIME);
      if(sc > 0)
         b += ",";
      b += "{\"s\":\"" + Esc(s) + "\",\"cm\":\"" + Esc(cm) + "\",\"ts\":" + N(ts, 8) + ",\"tv\":" + N(tv, 8)
           + ",\"vmin\":" + N(vmin, 8) + ",\"vstep\":" + N(vstep, 8) + ",\"mg1\":" + N(mg, 2)
           + ",\"exp\":" + IntegerToString(ex) + "}";
      sc++;
     }
   b += "]}";
   return b;
  }

//--- riwayat portofolio (tiap 10 menit) ------------------------------
datetime g_histNext = 0;
string HistJson()
  {
   if(!HistorySelect(0, TimeTradeServer() + 3600))
      return "";
   int nd = HistoryDealsTotal();
   string h = "";
   for(int i = MathMax(0, nd - 3000); i < nd; i++)
     {
      ulong t = HistoryDealGetTicket(i);
      double net = HistoryDealGetDouble(t, DEAL_PROFIT) + HistoryDealGetDouble(t, DEAL_SWAP)
                   + HistoryDealGetDouble(t, DEAL_COMMISSION) + HistoryDealGetDouble(t, DEAL_FEE);
      h += (h == "" ? "" : ",") + "[" + IntegerToString(HistoryDealGetInteger(t, DEAL_TIME)) + ","
           + IntegerToString(HistoryDealGetInteger(t, DEAL_TYPE)) + ",0,0," + N(net) + ","
           + IntegerToString(HistoryDealGetInteger(t, DEAL_ENTRY)) + "]";
     }
   return ",\"hist\":[" + h + "]";
  }

//--- kirim ----------------------------------------------------------
void Show()
  {
   Comment("SMC_Account | " + g_last + " | terkirim: " + IntegerToString(g_ok) + "\nHanya baca. Tidak ada order.");
  }

void Send()
  {
   string body = BuildBody();
   bool withHist = (TimeLocal() >= g_histNext);
   if(withHist)
      body = StringSubstr(body, 0, StringLen(body) - 1) + HistJson() + "}";
   char post[];
   char res[];
   string rh = "";
   int n = StringToCharArray(body, post, 0, WHOLE_ARRAY, CP_UTF8);
   if(n > 0)
      ArrayResize(post, n - 1);                      // buang karakter nol di ujung

   string url = BridgeUrl;
   while(StringLen(url) > 0 && StringSubstr(url, StringLen(url) - 1, 1) == "/")
      url = StringSubstr(url, 0, StringLen(url) - 1);

   string hdr = "Content-Type: application/json\r\nX-Key: " + BridgeKey + "\r\nX-Bridge-Key: " + BridgeKey + "\r\n";   // dua nama header: cocok untuk bridge versi lama dan baru
   ResetLastError();
   int code = WebRequest("POST", url + "/ingest-account", hdr, 4000, post, res, rh);
   if(code == -1)
     {
      int er = GetLastError();
      g_last = "GAGAL (err " + IntegerToString(er) + "): tambahkan " + url + " di Tools > Options > Expert Advisors > WebRequest, dan pastikan bridge jalan";
     }
   else if(code == 200)
     {
      g_ok++;
      if(withHist)
         g_histNext = TimeLocal() + 600;
      g_last = "OK";
     }
   else if(code == 401)
      g_last = "BridgeKey salah: salin ulang dari jendela bridge";
   else if(code == 404)
      g_last = "bridge lama: ganti mt5-bridge.js dengan versi 1.1";
   else
      g_last = "HTTP " + IntegerToString(code);
   Show();
  }

//--- siklus EA ------------------------------------------------------
int OnInit()
  {
   if(BridgeKey == "")
     {
      Comment("SMC_Account: isi BridgeKey (Kunci EA dari jendela bridge) di tab Inputs.");
      Print("SMC_Account: BridgeKey kosong.");
      return INIT_PARAMETERS_INCORRECT;
     }
   ParseSyms();
   EventSetTimer(MathMax(1, SendSec));
   Show();
   Send();
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Comment("");
  }

void OnTimer()
  {
   Send();
  }

void OnTick()
  {
  }
//+------------------------------------------------------------------+
