# GoldenHour AI — Real-Time Ambulance-to-ER Triage Voice Agent

Real-time Ambulance-to-ER voice triage and dispatch console powered by Gemini Live API, React, Express, WebSockets, and Google Cloud Firestore.

## Setup Before Running or Deploying

1. **Configure Firebase (`firebase-applet-config.json`)**
   - Create or attach Firebase in your GCP project and register a Web App.
   - Replace the placeholder values in `firebase-applet-config.json` with your Firebase Web App config.
   - Set `"firestoreDatabaseId"` to `"(default)"` or your named Firestore database ID.
   - In **Firebase Console → Authentication → Sign-in method**, enable **Google**.
   - In **Firebase Console → Authentication → Settings → Authorized domains**, add `localhost` and your Cloud Run / production hostname.

2. **Publish Firestore Rules (`firestore.rules`)**
   - Update `admin@example.com` in `firestore.rules` (line 19) to your admin email address.
   - Review and publish `firestore.rules` in **Firebase Console → Firestore Database → Rules** (or run `firebase deploy --only firestore:rules`).

3. **Set `GEMINI_API_KEY`**
   - For local development, copy `.env.example` to `.env` and set `GEMINI_API_KEY`.
   - For Cloud Run, store `GEMINI_API_KEY` in Google Secret Manager and mount it via `--set-secrets`.

## Local Development

```bash
npm install
npm run dev
```

## Deploy to Google Cloud Run

```bash
gcloud config set project YOUR_GCP_PROJECT_ID

gcloud run deploy goldenhour-ai \
  --source . \
  --region asia-south1 \
  --allow-unauthenticated \
  --timeout 3600 \
  --session-affinity \
  --max-instances 1 \
  --set-secrets GEMINI_API_KEY=GEMINI_API_KEY:latest
```
