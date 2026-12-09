# Apaaman

Apaaman is a community web app for messaging, local marketplace listings, and ride requests or offers.

## Requirements

- Node.js 22.13 or newer

## Run locally

```powershell
npm install
npm start
```

Open http://localhost:3000.

## Google sign-in

Google sign-in is optional. To enable it, create a **Web application** OAuth client in Google Cloud Console and add each app origin to that same client's **Authorized JavaScript origins** (origins must match exactly; do not include a path):

- `http://localhost:3000`
- `http://127.0.0.1:3000`
- `https://apaaman.site`

If the browser reports “The given origin is not allowed for the given client ID,” add the origin shown in the browser's address bar to the OAuth client configured below. Confirm that you edited the same client ID used by this server.

The easiest way to set the client ID is a `.env` file next to `server.js` (gitignored; `npm start` loads it automatically):

```
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
TMDB_API_KEY=your-tmdb-api-key
```

Alternatively, set it in the environment before starting the Node server:

```powershell
$env:GOOGLE_CLIENT_ID = 'your-client-id.apps.googleusercontent.com'
$env:TMDB_API_KEY = 'your-tmdb-api-key'
npm start
```

The Entertainment section uses the TMDB API for movie search, trending titles, trailers, and legal watch-provider links. Set `TMDB_API_KEY` in `.env` (or the server environment) to enable it. Keep the key private and never commit it. TMDB does not provide full movie streams.

Only the OAuth client ID is needed; do not put a client secret or service-account key in this app or commit credentials. New Google signups create an account immediately using the verified Google name and email. A phone number and PIN can be added later from **Me**; until then, phone/PIN login and phone-call links are unavailable. Existing phone/PIN users can connect a verified Google email from **Me**; after connecting, they can sign in using either method. Accounts are never linked merely because a signup provides an already-registered phone number.

## Python starter app

The repository also includes a minimal FastAPI app:

```powershell
py -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python -m uvicorn main:app --reload
```

Open http://localhost:8000. The API health check is at http://localhost:8000/health.

## Admin setup

On a new installation, optionally set `APAAMAN_ADMIN_PHONE` and `APAAMAN_ADMIN_PIN` before starting the server to create or update an admin account. The PIN must be 4–6 digits. Keep these values private; do not commit them to the repository.

Administrators can add member accounts using a name and phone number. Apaaman generates a temporary PIN that the member must change at first sign-in; share it privately. Administrators can also permanently remove Abigail; her bot account and direct chat history will be deleted and the app will not recreate her on restart.

The 18+ Videos section requires each member to confirm they are at least 18. Only administrators can add HTTPS links or upload MP4/WebM files (maximum 18 MB) or remove videos. Age confirmation is self-attested, not identity verification. Video files are stored in `adult-videos/`; the API checks the member's confirmation before serving them.

The SQLite database, uploaded images, and adult videos are stored locally in `data/`, `uploads/`, and `adult-videos/`. Back them up and use persistent storage. For setups that need the data stored elsewhere, set `APAAMAN_STORAGE_DIR` to that local path. This Node/SQLite implementation does not run directly on Cloudflare Pages/Workers; deploying there requires a separate D1/R2-compatible backend.

## Community sections

The Dashboard links to Education, Jobs, Health, News, and Entertainment. Administrators curate Education and Health resources; signed-in members can post job openings and community updates. Resource links must use HTTPS. Members can remove their own posts, and administrators can remove any post.

The Chats page presents member profiles one at a time: swipe left to pass or right to like, or use the buttons. Likes send one regular chat message that identifies the sender; existing conversations remain below the profile deck. Phone numbers are shown when provided. Members can add up to six profile photos from **Me**; the first photo is used as their avatar and the remaining photos appear on their profile.

## PIN recovery

Users who connected Google to their Apaaman profile can use **Forgot PIN?** on the login screen to verify that Google account and set a new PIN. This signs them in and revokes their other sessions. Users without a connected Google account must contact a community administrator through a trusted channel. The administrator can search for the account and issue a random temporary PIN; the user must change it before accessing the app. Administrators should independently verify the account holder before resetting a PIN and share temporary PINs privately.

The source code and Android APK releases are hosted on GitHub. Run the web app locally with the commands above; no cloud deployment is configured.

## Install on mobile

Open the site over HTTPS on your phone. On Android, choose **Install app** from the app screen or browser menu. On iPhone or iPad, use **Share → Add to Home Screen** in Safari. The installed app uses the same site, account, and server data.

## Android APK

The `android/` folder contains the Bubblewrap Trusted Web Activity project for `https://apaaman.site`. The signed APK is published under GitHub Releases and can also be built locally with Bubblewrap from that folder. Set `BUBBLEWRAP_KEYSTORE_PASSWORD` and `BUBBLEWRAP_KEY_PASSWORD` for the private signing key before building. Keep that key and its passwords backed up securely; they are intentionally not committed.

The Rides page opens on live OpenStreetMap tiles centered on Apam when online; the bundled offline map remains available with **Offline map**. The place-search bar remains visible in either map mode, though searches require an internet connection. Search for places in Ghana or tap **My location** to request location access. Online map tiles and searches are not cached for offline use. A place-search query is sent to OpenStreetMap's Nominatim service. Location is requested only after you tap **My location**; Apaaman does not send or save your coordinates, but OpenStreetMap can infer the approximate area you view from its tile requests. Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the Open Database License (ODbL) 1.0.

Riders can post pickup and destination requests, while drivers can search open ride requests and accept them. Riders can also search driver offers by route and request a match. Both sides can see the matched status and update the trip status; the app does not provide live driver tracking or payments.
