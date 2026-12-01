# VoiceDesk — AI Voice Receptionist

A multi-tenant AI phone agent for businesses. Callers ring your number, the agent picks up, greets them, answers questions from your price list, and captures booking enquiries — in **Hindi, English, Punjabi and Hinglish**.

**Swan Travels** is the first workspace (agent: **Swan Assistant**).

## Demo login

| | |
|---|---|
| URL | http://localhost:3000/app |
| Email | `demo@swantravels.in` |
| Password | `demo1234` |

The demo workspace is created automatically on first start, with 12 sample holiday packages, 6 cab routes and Swan Travels' policies already loaded. Change the password from **Account** before you go live, or set `SEED_DEMO=false` in production.

## How a call works

```
Caller ──► Jio number ──(forwarding)──► Exotel ExoPhone
                                          │ Voicebot applet (WebSocket, 8 kHz PCM)
                                          ▼
                                   VoiceDesk server
     Sarvam STT (streaming, auto language) ─► OpenAI (streaming) ─► Sarvam TTS (streaming)
                                          │
                                          ▼
                             Audio back to the caller in real time
```

- **Streaming end to end.** The agent starts speaking after the first sentence is generated, not after the whole reply.
- **Barge-in.** When the caller starts talking, the agent stops mid-sentence and listens.
- **Language matching.** Every turn is detected again, so callers can switch between Hindi, English, Punjabi and Hinglish freely. Each language has its own voice.
- **Grounded answers.** Prices and details come only from your spreadsheets and business notes.
- **Silence handling.** Asks "are you still there?" once, then says goodbye.
- **Human handover.** Forwards to your escalation number when a caller asks for a person.
- **Leads.** After each call, the name, destination, dates, travellers and budget are pulled out into the Leads page.

## Run it locally

Requires Node.js 22.13 or newer.

```bash
cd server
cp .env.example .env      # add SARVAM_API_KEY and OPENAI_API_KEY
npm install
npm run dev
```

Open http://localhost:3000/app and sign in with the demo login.

Run the tests:

```bash
npm test
```

## Go live with Exotel

1. **Accounts.** Create an [Exotel](https://my.exotel.com) account and complete business KYC (GST/PAN). Ask support to enable the **Voicebot applet** (AgentStream). Get API keys from [Sarvam](https://dashboard.sarvam.ai) and [OpenAI](https://platform.openai.com).
2. **Deploy** the `server/` folder to any host that supports WebSockets (Railway, Render, Fly.io, a VPS). Set these in its environment:
   ```
   NODE_ENV=production
   PUBLIC_URL=https://your-domain.com
   JWT_SECRET=<openssl rand -hex 48>
   TELEPHONY_STREAM_TOKEN=<openssl rand -hex 24>
   SARVAM_API_KEY=...
   OPENAI_API_KEY=...
   SEED_DEMO=false
   ```
   Mount a persistent disk at `server/data/` so the database survives restarts.
3. **Exotel flow.** In Exotel → App Bazaar → create an app:
   - **Voicebot** applet → URL shown on the dashboard's **Phone number** page.
   - **Passthru** applet (sync) → `https://your-domain.com/telephony/exotel/after-stream`
     - 200 branch → **Connect** to your escalation number.
     - Default branch → **Hangup**.
   - Assign the app to your ExoPhone.
4. **Dashboard.** Add the ExoPhone under **Phone number**, upload your packages under **Knowledge & data**, and set the escalation number under **Agent & voice**.
5. **Test.** Call the ExoPhone from another phone. The call should appear in **Call logs** and the number should show **Verified**.
6. **Forward your Jio number** — only after step 5 works. From the Jio phone dial `*21*<ExoPhone>#` (all calls) or `*61*<ExoPhone>#` (unanswered only). Dial `##21#` to turn it off. Keep the SIM active; do not port it.

## Spreadsheet format

Row 1 holds the column names, one row per package. Any columns work — the agent reads them all. Example:

| Package | Destination | Duration | Price | Hotel | Includes |
|---|---|---|---|---|---|
| Goa Beach Escape | Goa | 4 days 3 nights | Rs 12,999 per person | Calangute 3-star | Hotel, breakfast, transfers |

Google Sheets: share the sheet as "Anyone with the link → Viewer", or set `GOOGLE_SA_JSON` and share it with the service account email shown on the dashboard. Press **Sync now** after changing prices.

## Project layout

```
index.html, styles.css …   marketing site (served at /)
dashboard/                 dashboard (served at /app)
server/
  src/index.js             HTTP server, security headers, routes
  src/config.js            environment settings
  src/db.js, store.js      SQLite schema and queries (per workspace)
  src/seed.js              Swan Travels demo workspace
  src/routes/              auth, agent, data, insights, telephony
  src/telephony/           Exotel WebSocket gateway and protocol
  src/voice/               call session, STT, TTS, LLM, barge-in pacer, language, knowledge
  src/services/            Excel and Google Sheets import
  test/                    unit tests and a full simulated call
```

## Costs (approximate, per minute of call)

| Item | Cost |
|---|---|
| Exotel telephony + streaming | ask Exotel sales (typically ₹0.5–1.5) |
| Sarvam speech-to-text | ₹0.49 |
| Sarvam text-to-speech | ~₹0.5 (₹2 per 1,000 characters) |
| OpenAI gpt-4o-mini | ~₹0.05 |
| Jio forwarding | per your Jio plan |

The dashboard tracks minutes, characters and tokens per call.

## Before you scale

- SQLite handles one server comfortably. Move to Postgres before running more than one instance.
- Ask Exotel for their IP ranges and allow only those on your firewall, in addition to the stream token.
- Record consent: if you enable call recording in Exotel, tell callers in the greeting.
