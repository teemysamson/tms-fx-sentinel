# TMS FX SENTINEL — Headway MT5 sender

This folder contains a **read-only** MetaTrader 5 Expert Advisor. It scans MT5 account history and submits supported, closed Headway deals to the TMS FX SENTINEL receiver. It never opens, modifies, or closes trades.

## Files

- `TMS_Headway_ReadOnly_Sender.mq5` — Expert Advisor source.
- Receiver: `POST /broker/headway/ingest` in the Cloudflare Worker.

## Important status

This is an initial sender implementation. It has **not** been compiled in MetaEditor or tested against a live Headway terminal. Do not treat it as production-ready until it compiles and passes the demo checklist below. It is not runnable in MT5 Android; it requires desktop MT5 or a hosted Windows MT5 terminal.

## Configuration

1. Deploy the receiver only after the sender has passed review and demo testing.
2. Configure the Worker secret named `HEADWAY_INGEST_SECRET` with a random secret of at least 32 characters. Keep the value private.
3. In desktop MT5, copy the EA into `MQL5/Experts/TMS_Headway_ReadOnly_Sender.mq5` and compile it in MetaEditor.
4. In MT5, allow the exact HTTPS Worker host under **Tools → Options → Expert Advisors → Allow WebRequest for listed URL**.
5. Attach the EA to one chart. Enable Algo Trading for the EA's timer/WebRequest functions. It does not send trading orders.
6. Set `IngestURL` to the deployed Worker URL ending in `/broker/headway/ingest`, and set `SharedSecret` locally to the same value as the Worker secret. Never commit or send the secret in chat.

## Demo-first test checklist

- Use a Headway demo account first.
- Confirm the receiver rejects a missing or wrong signature (401).
- Close one small demo position and confirm the receiver responds 202.
- Check Cloudflare KV for a `broker:headway:deal:v1:<dealId>` record.
- Restart the terminal and confirm the sender does not re-import the same ticket.
- Test a partial close and compare the deal-level profit, commission, swap, fee, volume, side and timestamps with MT5 history.
- Verify broker symbol suffixes are normalized to the supported base symbol.
- Do not use the data for public “verified results” until independently reconciled with a broker statement.

## Data semantics and limitations

- Each MT5 closing deal is sent separately. Partial closes are separate deal records, not automatically grouped into one whole-position result.
- Entry price is calculated as a volume-weighted average of opening deals found for that position ID.
- Only the eight configured symbols are sent. Other instruments are skipped.
- Records are labelled `BROKER_REPORTED`; they are not independently audited confirmations.
- The receiver uses Cloudflare KV, whose duplicate check is best-effort under concurrent writes.
- The EA keeps a local last-ticket cursor in MT5 terminal Global Variables. If you reset terminal data or switch terminals, the cursor may reset and older deals may be resent; receiver idempotency should catch those duplicates.
- No account number, login credentials, order instructions, deposits or withdrawals are sent.
