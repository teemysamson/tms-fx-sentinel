#property strict
#property version   "1.00"
#property description "TMS FX SENTINEL - read-only Headway MT5 closed-deal sender"

input string IngestURL = "https://YOUR-WORKER.workers.dev/broker/headway/ingest";
input string SharedSecret = ""; // Set locally in EA inputs. Never share or commit this value.
input int    ScanIntervalSeconds = 60;
input int    InitialHistoryDays = 30;
input int    RequestTimeoutMs = 15000;

long g_lastSentTicket = 0;
string g_stateKey = "";

bool IsAllowedBaseSymbol(const string symbol, string &normalized)
{
   string allowed[] = {"XAUUSD","EURUSD","GBPUSD","USDJPY","USDCHF","USDCAD","AUDUSD","NZDUSD"};
   for(int i=0; i<ArraySize(allowed); i++)
   {
      if(StringFind(symbol, allowed[i]) == 0)
      {
         normalized = allowed[i];
         return true;
      }
   }
   return false;
}

bool ToUtf8(const string value, uchar &bytes[])
{
   ArrayResize(bytes, 0);
   int count = StringToCharArray(value, bytes, 0, WHOLE_ARRAY, CP_UTF8);
   if(count <= 0) return false;
   if(bytes[count-1] == 0) ArrayResize(bytes, count-1);
   return true;
}

string BytesToHex(const uchar &bytes[])
{
   string result = "";
   for(int i=0; i<ArraySize(bytes); i++)
      result += StringFormat("%02x", (int)bytes[i]);
   return result;
}

bool Sha256(const uchar &input[], uchar &digest[])
{
   uchar emptyKey[];
   ArrayResize(emptyKey, 0);
   ArrayResize(digest, 0);
   int n = CryptEncode(CRYPT_HASH_SHA256, input, emptyKey, digest);
   return (n == 32 && ArraySize(digest) == 32);
}

bool HmacSha256Hex(const string secret, const string message, string &hex)
{
   uchar key[], msg[];
   if(!ToUtf8(secret, key) || !ToUtf8(message, msg)) return false;

   if(ArraySize(key) > 64)
   {
      uchar shortened[];
      if(!Sha256(key, shortened)) return false;
      ArrayCopy(key, shortened);
   }

   uchar ipad[], opad[];
   ArrayResize(ipad, 64);
   ArrayResize(opad, 64);
   for(int i=0; i<64; i++)
   {
      uchar k = (i < ArraySize(key)) ? key[i] : (uchar)0;
      ipad[i] = (uchar)(k ^ 0x36);
      opad[i] = (uchar)(k ^ 0x5c);
   }

   uchar innerInput[], outerInput[], innerHash[], finalHash[];
   ArrayResize(innerInput, 64 + ArraySize(msg));
   ArrayCopy(innerInput, ipad, 0, 0, 64);
   if(ArraySize(msg) > 0)
      ArrayCopy(innerInput, msg, 64, 0, ArraySize(msg));

   if(!Sha256(innerInput, innerHash)) return false;

   ArrayResize(outerInput, 64 + ArraySize(innerHash));
   ArrayCopy(outerInput, opad, 0, 0, 64);
   ArrayCopy(outerInput, innerHash, 64, 0, ArraySize(innerHash));

   if(!Sha256(outerInput, finalHash)) return false;
   hex = BytesToHex(finalHash);
   return (StringLen(hex) == 64);
}

string JsonNumber(const double value, const int digits)
{
   return DoubleToString(value, digits);
}

bool GetPositionOpenDetails(const ulong positionId, double &entryPrice,
                            datetime &openedAt, ENUM_DEAL_TYPE &openType,
                            double &openedVolume, double &openingCommission,
                            double &openingFee)
{
   if(!HistorySelectByPosition(positionId)) return false;

   double totalVolume = 0.0;
   double weightedPrice = 0.0;
   openingCommission = 0.0;
   openingFee = 0.0;
   long firstTime = 0;
   bool found = false;

   int total = HistoryDealsTotal();
   for(int i=0; i<total; i++)
   {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0) continue;

      long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
      if(entry != DEAL_ENTRY_IN) continue;

      ENUM_DEAL_TYPE type = (ENUM_DEAL_TYPE)HistoryDealGetInteger(ticket, DEAL_TYPE);
      if(type != DEAL_TYPE_BUY && type != DEAL_TYPE_SELL) continue;

      double volume = HistoryDealGetDouble(ticket, DEAL_VOLUME);
      double price = HistoryDealGetDouble(ticket, DEAL_PRICE);
      long dealTime = HistoryDealGetInteger(ticket, DEAL_TIME);
      if(volume <= 0 || price <= 0) continue;

      if(!found || dealTime < firstTime)
      {
         firstTime = dealTime;
         openType = type;
      }
      weightedPrice += volume * price;
      totalVolume += volume;
      openingCommission += HistoryDealGetDouble(ticket, DEAL_COMMISSION);
      openingFee += HistoryDealGetDouble(ticket, DEAL_FEE);
      found = true;
   }

   if(!found || totalVolume <= 0) return false;
   entryPrice = weightedPrice / totalVolume;
   openedVolume = totalVolume;
   openedAt = (datetime)firstTime;
   return true;
}

bool SendClosedDeal(const ulong ticket)
{
   if(!HistoryDealSelect(ticket)) return false;

   long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
   if(entry != DEAL_ENTRY_OUT && entry != DEAL_ENTRY_OUT_BY)
      return true; // Ignore opening/reversal deals; continue scanning later tickets.

   string rawSymbol = HistoryDealGetString(ticket, DEAL_SYMBOL);
   string symbol = "";
   if(!IsAllowedBaseSymbol(rawSymbol, symbol)) return true; // Unsupported symbol: skip.

   ulong positionId = (ulong)HistoryDealGetInteger(ticket, DEAL_POSITION_ID);
   double entryPrice = 0.0;
   double openedVolume = 0.0;
   double openingCommission = 0.0;
   double openingFee = 0.0;
   datetime openedAt = 0;
   ENUM_DEAL_TYPE openType = DEAL_TYPE_BUY;
   if(!GetPositionOpenDetails(positionId, entryPrice, openedAt, openType,
                              openedVolume, openingCommission, openingFee))
   {
      Print("TMS Headway: cannot resolve opening deal for position ", positionId,
            "; will retry on next scan.");
      return false;
   }

   double volume = HistoryDealGetDouble(ticket, DEAL_VOLUME);
   double exitPrice = HistoryDealGetDouble(ticket, DEAL_PRICE);
   datetime closedAt = (datetime)HistoryDealGetInteger(ticket, DEAL_TIME);
   double profit = HistoryDealGetDouble(ticket, DEAL_PROFIT);
   double commission = HistoryDealGetDouble(ticket, DEAL_COMMISSION);
   double swap = HistoryDealGetDouble(ticket, DEAL_SWAP);
   double fee = HistoryDealGetDouble(ticket, DEAL_FEE);
   if(openedVolume > 0.0)
   {
      double openingCostShare = volume / openedVolume;
      commission += openingCommission * openingCostShare;
      fee += openingFee * openingCostShare;
   }
   string side = (openType == DEAL_TYPE_BUY) ? "BUY" : "SELL";
   string currency = AccountInfoString(ACCOUNT_CURRENCY);

   if(volume <= 0 || entryPrice <= 0 || exitPrice <= 0 ||
      openedAt <= 0 || closedAt <= openedAt || StringLen(currency) != 3)
   {
      Print("TMS Headway: invalid closed deal fields for ticket ", ticket);
      return false;
   }

   int priceDigits = (int)SymbolInfoInteger(rawSymbol, SYMBOL_DIGITS);
   int volumeDigits = 8;
   string body = "{\"version\":1,\"broker\":\"HEADWAY\",\"platform\":\"MT5\",\"deals\":[{";
   body += "\"dealId\":\"" + (string)ticket + "\",";
   body += "\"symbol\":\"" + symbol + "\",";
   body += "\"side\":\"" + side + "\",";
   body += "\"status\":\"CLOSED\",";
   body += "\"volume\":" + JsonNumber(volume, volumeDigits) + ",";
   body += "\"entryPrice\":" + JsonNumber(entryPrice, priceDigits) + ",";
   body += "\"exitPrice\":" + JsonNumber(exitPrice, priceDigits) + ",";
   body += "\"openedAt\":" + (string)(long)openedAt + ",";
   body += "\"closedAt\":" + (string)(long)closedAt + ",";
   body += "\"profit\":" + JsonNumber(profit, 8) + ",";
   body += "\"commission\":" + JsonNumber(commission, 8) + ",";
   body += "\"swap\":" + JsonNumber(swap, 8) + ",";
   body += "\"fee\":" + JsonNumber(fee, 8) + ",";
   body += "\"currency\":\"" + currency + "\"}]}";

   string timestamp = (string)(long)TimeGMT();
   string signature = "";
   if(!HmacSha256Hex(SharedSecret, timestamp + "." + body, signature))
   {
      Print("TMS Headway: HMAC generation failed.");
      return false;
   }

   uchar requestData[];
   if(!ToUtf8(body, requestData)) return false;

   string headers = "Content-Type: application/json\r\n";
   headers += "X-TMS-Timestamp: " + timestamp + "\r\n";
   headers += "X-TMS-Signature: " + signature + "\r\n";

   uchar responseData[];
   string responseHeaders = "";
   ResetLastError();
   int status = WebRequest("POST", IngestURL, headers, RequestTimeoutMs,
                           requestData, responseData, responseHeaders);
   if(status == -1)
   {
      Print("TMS Headway: WebRequest failed. Error ", GetLastError(),
            ". Add the Worker host to MT5 Tools > Options > Expert Advisors > allowed URLs.");
      return false;
   }

   string responseText = CharArrayToString(responseData, 0, -1, CP_UTF8);
   if(status == 202)
   {
      Print("TMS Headway: accepted closed deal ", ticket, ". ", responseText);
      return true;
   }

   Print("TMS Headway: receiver returned HTTP ", status, ". ", responseText);
   return false;
}

void ScanAndSend()
{
   datetime toTime = TimeCurrent();
   datetime fromTime = toTime - (InitialHistoryDays * 86400);
   if(!HistorySelect(fromTime, toTime))
   {
      Print("TMS Headway: HistorySelect failed. Error ", GetLastError());
      return;
   }

   // Snapshot ticket IDs first. GetPositionOpenDetails() calls
   // HistorySelectByPosition(), which replaces MT5's current history selection.
   int total = HistoryDealsTotal();
   ulong tickets[];
   ArrayResize(tickets, 0);
   for(int i=0; i<total; i++)
   {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0 || (long)ticket <= g_lastSentTicket) continue;
      int n = ArraySize(tickets);
      ArrayResize(tickets, n + 1);
      tickets[n] = ticket;
   }

   for(int i=0; i<ArraySize(tickets); i++)
   {
      ulong ticket = tickets[i];
      if(SendClosedDeal(ticket))
      {
         g_lastSentTicket = (long)ticket;
         GlobalVariableSet(g_stateKey, (double)g_lastSentTicket);
      }
      else
      {
         // Preserve ordering: retry this ticket before later deals.
         break;
      }
   }
}

int OnInit()
{
   if(StringLen(SharedSecret) < 32)
   {
      Print("TMS Headway: SharedSecret must contain at least 32 characters.");
      return INIT_PARAMETERS_INCORRECT;
   }
   if(StringFind(IngestURL, "https://") != 0 ||
      StringFind(IngestURL, "YOUR-WORKER") >= 0)
   {
      Print("TMS Headway: set IngestURL to the deployed HTTPS Worker endpoint.");
      return INIT_PARAMETERS_INCORRECT;
   }

   g_stateKey = "TMS_HEADWAY_LAST_" + (string)AccountInfoInteger(ACCOUNT_LOGIN);
   if(GlobalVariableCheck(g_stateKey))
      g_lastSentTicket = (long)GlobalVariableGet(g_stateKey);

   EventSetTimer(MathMax(10, ScanIntervalSeconds));
   Print("TMS FX SENTINEL Headway sender started in read-only mode. No orders will be placed.");
   ScanAndSend();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTimer()
{
   ScanAndSend();
}
