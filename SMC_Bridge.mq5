//+------------------------------------------------------------------+
//| SMC_Bridge.mq5                                                   |
//| Mengirim tick dan candle MT5 ke mt5-bridge.js (data harga saja). |
//| EA ini TIDAK membuka, mengubah, atau menutup order, dan tidak    |
//| membaca saldo atau akun.                                         |
//+------------------------------------------------------------------+
#property copyright "SMC Auto Analyzer"
#property version   "1.00"
#property description "Kirim tick + candle M1..D1 ke mt5-bridge.js. Hanya data harga."

input string BridgeKey   = "";                       // Kunci EA dari jendela bridge
input string SymbolList  = "";                       // Contoh: EURUSD,XAUUSD (kosong = simbol chart ini)
input string BridgeUrl   = "http://127.0.0.1:8765";  // Alamat bridge
input int    HistoryBars = 500;                      // Candle riwayat per timeframe
input int    TimerMs     = 500;                      // Interval kirim tick (ms)

#define NTF 6
ENUM_TIMEFRAMES g_tf[NTF]  = {PERIOD_M1, PERIOD_M5, PERIOD_M15, PERIOD_H1, PERIOD_H4, PERIOD_D1};
string          g_tfn[NTF] = {"M1", "M5", "M15", "H1", "H4", "D1"};

string g_syms[];
long   g_lastMsc[];
int    g_hist[];      // n*NTF: 0=belum terkirim, 1=terkirim, 2=sinkron ulang selesai
ulong  g_histAt[];    // n*NTF: waktu kirim pertama (ms)
int    g_n         = 0;
string g_epoch     = "";
string g_status    = "mulai";
long   g_ticksSent = 0;
ulong  g_lastBars  = 0;
ulong  g_lastShow  = 0;
ulong  g_retryAt   = 0;   // jeda 2 detik setelah gagal kirim

//+------------------------------------------------------------------+
string TrimStr(string s)
{
   StringTrimLeft(s);
   StringTrimRight(s);
   return s;
}

//+------------------------------------------------------------------+
void Show()
{
   ulong nowMs = GetTickCount64();
   if(nowMs - g_lastShow < 1000)
      return;
   g_lastShow = nowMs;
   Comment("SMC_Bridge | " + IntegerToString(g_n) + " simbol | " + g_status + " | tick terkirim " + IntegerToString(g_ticksSent));
}

//+------------------------------------------------------------------+
string Field(const string src, const string name)
{
   string key = "\"" + name + "\":\"";
   int p = StringFind(src, key);
   if(p < 0)
      return "";
   p += StringLen(key);
   int q = StringFind(src, "\"", p);
   if(q < 0)
      return "";
   return StringSubstr(src, p, q - p);
}

long g_flowMsc[];   // tick transaksi terakhir yang sudah terkirim

//+------------------------------------------------------------------+
// Tick transaksi + DOM (hanya bila broker menyediakannya)
void FlowStep(const long off)
{
   string flow = "", book = "";
   for(int i = 0; i < g_n; i++)
   {
      string s = g_syms[i];
      if(g_flowMsc[i] == 0)
         g_flowMsc[i] = ((long)TimeTradeServer() - 3600) * 1000;
      MqlTick a[];
      int got = CopyTicksRange(s, a, COPY_TICKS_TRADE, (ulong)(g_flowMsc[i] + 1), 0);
      if(got > 0)
      {
         int n = MathMin(got, 500);
         string k = "";
         for(int j = 0; j < n; j++)
            k += (j > 0 ? "," : "") + "[" + IntegerToString(a[j].time_msc) + "," + DoubleToString(a[j].bid, _Digits > 8 ? _Digits : 8) + "," +
                 DoubleToString(a[j].ask, 8) + "," + DoubleToString(a[j].last, 8) + "," + DoubleToString(a[j].volume_real, 2) + "," +
                 IntegerToString((long)a[j].flags) + "]";
         g_flowMsc[i] = a[n - 1].time_msc;
         flow += (flow == "" ? "" : ",") + "{\"s\":\"" + s + "\",\"k\":[" + k + "]}";
      }
      MqlBookInfo d[];
      if(MarketBookGet(s, d) && ArraySize(d) > 0)
      {
         string bid = "", ask = "";
         int m = ArraySize(d);
         for(int j = 0; j < m; j++)
            if(d[j].type == BOOK_TYPE_BUY)
               bid += (bid == "" ? "" : ",") + "[" + DoubleToString(d[j].price, 8) + "," + DoubleToString(d[j].volume_real, 2) + "]";
         for(int j = m - 1; j >= 0; j--)
            if(d[j].type == BOOK_TYPE_SELL)
               ask += (ask == "" ? "" : ",") + "[" + DoubleToString(d[j].price, 8) + "," + DoubleToString(d[j].volume_real, 2) + "]";
         book += (book == "" ? "" : ",") + "{\"s\":\"" + s + "\",\"b\":[" + bid + "],\"a\":[" + ask + "]}";
      }
   }
   if(flow != "" || book != "")
      Send("{\"v\":1,\"off\":" + IntegerToString(off) + ",\"ticks\":[],\"bars\":[],\"flow\":[" + flow + "],\"book\":[" + book + "]}");
}

//+------------------------------------------------------------------+
void ResetHistory()
{
   ArrayInitialize(g_flowMsc, 0);
   ArrayInitialize(g_hist, 0);
   ArrayInitialize(g_histAt, 0);
}

//+------------------------------------------------------------------+
bool Send(const string body)
{
   char   data[];
   char   result[];
   string rh;
   int len = StringToCharArray(body, data, 0, WHOLE_STRING, CP_UTF8);
   if(len <= 0)
      return false;
   ArrayResize(data, len - 1);   // buang karakter nol penutup

   string headers = "Content-Type: application/json\r\nX-Key: " + BridgeKey + "\r\n";
   ResetLastError();
   int code = WebRequest("POST", BridgeUrl + "/ingest", headers, 5000, data, result, rh);
   if(code == -1)
   {
      g_retryAt = GetTickCount64() + 2000;
      int e = GetLastError();
      if(e == 4014)
         g_status = "URL belum diizinkan (Tools > Options > Expert Advisors > Add URL)";
      else
         g_status = "bridge tidak terjangkau (err " + IntegerToString(e) + ")";
      return false;
   }
   string resp = CharArrayToString(result, 0, WHOLE_STRING, CP_UTF8);
   if(code == 401 || code == 403)
   {
      g_retryAt = GetTickCount64() + 2000;
      g_status = "BridgeKey salah";
      return false;
   }
   if(code != 200)
   {
      g_retryAt = GetTickCount64() + 2000;
      g_status = "bridge HTTP " + IntegerToString(code);
      return false;
   }
   g_retryAt = 0;
   g_status  = "OK";
   string ep = Field(resp, "epoch");
   if(ep != "" && ep != g_epoch)
   {
      if(g_epoch != "")
         ResetHistory();       // bridge direstart: kirim ulang riwayat
      g_epoch = ep;
   }
   return true;
}

//+------------------------------------------------------------------+
// Satu objek {"s":..,"tf":..,"d":[[t,o,h,l,c,v],...]} berisi 'count' candle terakhir
string BarsJson(const int si, const int ti, const int count)
{
   MqlRates r[];
   ArraySetAsSeries(r, false);
   int got = CopyRates(g_syms[si], g_tf[ti], 0, count, r);
   if(got <= 0)
      return "";
   int dg = (int)SymbolInfoInteger(g_syms[si], SYMBOL_DIGITS);
   string s = "{\"s\":\"" + g_syms[si] + "\",\"tf\":\"" + g_tfn[ti] + "\",\"d\":[";
   for(int i = 0; i < got; i++)
   {
      if(i > 0)
         s += ",";
      s += "[" + IntegerToString((long)r[i].time) + "," +
           DoubleToString(r[i].open, dg) + "," +
           DoubleToString(r[i].high, dg) + "," +
           DoubleToString(r[i].low, dg) + "," +
           DoubleToString(r[i].close, dg) + "," +
           IntegerToString((long)r[i].tick_volume) + "]";
   }
   s += "]}";
   return s;
}

//+------------------------------------------------------------------+
void HistoryStep(const ulong nowMs, const long off)
{
   int budget = 2;                 // maksimal 2 paket riwayat per putaran timer
   int total  = g_n * NTF;
   int cnt    = HistoryBars;
   if(cnt < 50)   cnt = 50;
   if(cnt > 5000) cnt = 5000;

   for(int idx = 0; idx < total && budget > 0; idx++)
   {
      bool need = false;
      if(g_hist[idx] == 0)
         need = true;
      else if(g_hist[idx] == 1 && nowMs - g_histAt[idx] >= 20000)
         need = true;               // sinkron ulang sekali, sekitar 20 detik setelah kirim pertama
      if(!need)
         continue;

      int si = idx / NTF;
      int ti = idx % NTF;
      string j = BarsJson(si, ti, cnt);
      if(j == "")
      {
         if(g_hist[idx] == 1)
            g_hist[idx] = 2;        // sinkron ulang gagal: lewati saja
         continue;                  // riwayat belum siap: coba lagi di putaran berikutnya
      }
      budget--;
      string body = "{\"v\":1,\"off\":" + IntegerToString(off) + ",\"hist\":1,\"ticks\":[],\"bars\":[" + j + "]}";
      if(!Send(body))
         return;
      if(g_hist[idx] == 0)
      {
         g_hist[idx]   = 1;
         g_histAt[idx] = nowMs;
      }
      else
         g_hist[idx] = 2;
   }
}

//+------------------------------------------------------------------+
int OnInit()
{
   string raw = SymbolList;
   StringReplace(raw, ";", ",");
   string parts[];
   int cnt = 0;
   if(StringLen(TrimStr(raw)) > 0)
      cnt = StringSplit(raw, ',', parts);
   if(cnt <= 0)
   {
      ArrayResize(parts, 1);
      parts[0] = _Symbol;
      cnt = 1;
   }

   ArrayResize(g_syms, 0);
   for(int i = 0; i < cnt; i++)
   {
      string s = TrimStr(parts[i]);
      if(s == "")
         continue;
      bool dup = false;
      for(int k = 0; k < ArraySize(g_syms); k++)
         if(g_syms[k] == s)
            dup = true;
      if(dup)
         continue;
      if(!SymbolSelect(s, true))
      {
         Print("SMC_Bridge: simbol '", s, "' TIDAK ADA di Market Watch broker ini. Cek penulisan (huruf besar/kecil, akhiran).");
         continue;
      }
      int n = ArraySize(g_syms);
      ArrayResize(g_syms, n + 1);
      g_syms[n] = s;
   }

   g_n = ArraySize(g_syms);
   ArrayResize(g_lastMsc, g_n);
   ArrayInitialize(g_lastMsc, 0);
   ArrayResize(g_hist, g_n * NTF);
   ArrayResize(g_histAt, g_n * NTF);
   ArrayResize(g_flowMsc, g_n);
   ResetHistory();
   for(int i = 0; i < g_n; i++)
      MarketBookAdd(g_syms[i]);

   if(StringLen(BridgeKey) == 0)
      g_status = "BridgeKey kosong (isi di tab Inputs)";
   else if(g_n == 0)
      g_status = "tidak ada simbol valid";
   else
      g_status = "menyambung";

   int ms = TimerMs;
   if(ms < 50)
      ms = 50;
   EventSetMillisecondTimer(ms);
   Print("SMC_Bridge aktif: ", g_n, " simbol -> ", BridgeUrl);
   g_lastShow = 0;
   Show();
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   EventKillTimer();
   for(int i = 0; i < g_n; i++)
      MarketBookRelease(g_syms[i]);
   Comment("");
}

//+------------------------------------------------------------------+
void OnTimer()
{
   if(g_n == 0 || StringLen(BridgeKey) == 0)
   {
      Show();
      return;
   }

   ulong nowMs = GetTickCount64();
   if(nowMs < g_retryAt)
   {
      Show();
      return;
   }
   long  off   = (long)(TimeTradeServer() - TimeGMT());   // selisih waktu server broker terhadap UTC (detik)

   // 1) tick baru
   string ticks = "";
   int    nt    = 0;
   for(int i = 0; i < g_n; i++)
   {
      MqlTick t;
      if(!SymbolInfoTick(g_syms[i], t))
         continue;
      if(t.bid <= 0.0)
         continue;
      if(t.time_msc == g_lastMsc[i])
         continue;
      g_lastMsc[i] = t.time_msc;
      int dg = (int)SymbolInfoInteger(g_syms[i], SYMBOL_DIGITS);
      if(nt > 0)
         ticks += ",";
      ticks += "{\"s\":\"" + g_syms[i] + "\",\"b\":" + DoubleToString(t.bid, dg) +
               ",\"a\":" + DoubleToString(t.ask, dg) +
               ",\"t\":" + IntegerToString(t.time_msc) + "}";
      nt++;
   }

   // 2) candle berjalan (2 candle terakhir tiap timeframe), tiap 2 detik
   string bars = "";
   int    nb   = 0;
   if(nowMs - g_lastBars >= 5000)
   {
      g_lastBars = nowMs;
      for(int i = 0; i < g_n; i++)
      {
         for(int k = 0; k < NTF; k++)
         {
            string j = BarsJson(i, k, 2);
            if(j == "")
               continue;
            if(nb > 0)
               bars += ",";
            bars += j;
            nb++;
         }
      }
   }

   if(nt > 0 || nb > 0)
   {
      string body = "{\"v\":1,\"off\":" + IntegerToString(off) + ",\"ticks\":[" + ticks + "],\"bars\":[" + bars + "]}";
      if(Send(body))
         g_ticksSent += nt;
   }

   FlowStep(off);

   // 3) riwayat (bertahap, otomatis kirim ulang bila bridge direstart)
   HistoryStep(nowMs, off);
   Show();
}
//+------------------------------------------------------------------+
