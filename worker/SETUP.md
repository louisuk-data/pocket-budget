# Live bank connection: setup

Pocket Budget reads your bank transactions through a small **bank bridge** of your own. The bridge is a free Cloudflare Worker that holds your Enable Banking key and your bank session, so neither one is in the public app or the APK.

```
Pocket Budget (phone)  ──passphrase──▶  your Cloudflare Worker  ──signed requests──▶  Enable Banking  ──▶  your bank
```

Enable Banking's free "restricted" mode only reads accounts **you** have linked to your own application. That makes it fine for personal use, but other people who install Pocket Budget would need their own bridge.

This takes about 20 minutes. Do the steps in this order, because Enable Banking needs the bridge address first.

## 1. Create the Worker (Cloudflare)

1. Sign in at dash.cloudflare.com (a free account is fine).
2. Go to **Workers & Pages → Create → Create Worker**. Name it `pocket-bank` and click **Deploy**.
3. Note its address, something like `https://pocket-bank.<you>.workers.dev`.
4. Click **Edit code**, delete everything, paste in the whole of `worker/worker.js`, then click **Deploy**.

## 2. Create a KV store (where the bridge keeps your bank session)

1. Go to **Storage & Databases → KV → Create namespace** and name it `pocket-bank`.
2. Open your Worker, then **Settings → Bindings → Add → KV namespace**.
   - Variable name: `POCKET_KV`
   - Namespace: `pocket-bank`

## 3. Register with Enable Banking

1. Sign up at enablebanking.com and open the Control Panel.
2. Register a new application and choose the **Production** environment.
   - Name: Pocket Budget (personal)
   - Allowed redirect URL: `https://pocket-bank.<you>.workers.dev/callback`. This must match your Worker address exactly, with `/callback` on the end.
3. When it's created you get an **application ID** and a **private key file** (`.pem`). Keep the file safe and never put it in the GitHub repo.
4. Use **Link accounts** on the application to link your Chase, Bank of Scotland and Revolut accounts. This switches the app to restricted mode, so it can read only those accounts. **Check the bank list here: it shows which of your banks Enable Banking supports.**

## 4. Add the settings to the Worker

Open your Worker, then **Settings → Variables and Secrets → Add**:

| Name | Type | Value |
|---|---|---|
| `EB_APP_ID` | Secret | your Enable Banking application ID |
| `EB_PRIVATE_KEY` | Secret | open the `.pem` file in a text editor and paste all of it, including the `-----BEGIN` and `-----END` lines |
| `PASSPHRASE` | Secret | a long made-up password, such as four random words |
| `APP_ORIGIN` | Text | `https://louisuk-data.github.io` |
| `APP_URL` | Text | `https://louisuk-data.github.io/pocket-budget/` |

Click **Deploy** after saving.

## 5. Connect from Pocket Budget

1. In Pocket Budget, open **Settings → Live bank connection**.
2. Enter the bridge address (`https://pocket-bank.<you>.workers.dev`) and your passphrase, then tap **Save and check**.
3. Pick your bank and tap **Connect**. Log in to your bank and approve access.
4. When the page says **Bank connected**, switch back to Pocket Budget. It syncs on its own. You can also tap **Sync from bank** on the Reconcile tab.
5. Repeat step 3 for each bank.

## Good to know

- **Syncing:** it happens when you open the app (at most every 6 hours) or when you tap Sync. Only booked transactions come in, not pending ones.
- **CSV and live together:** a CSV line and a live line with the same date and amount count as one, so they aren't added twice.
- **Renewing:** bank access lasts up to 90 or 180 days, depending on the bank. The date shows under each bank in Settings. When it runs out, tap Connect for that bank again.
- **Security:** the passphrase stays on your phone and isn't in backups. The Worker refuses any request without it and only answers your GitHub Pages site. If you think the passphrase has leaked, change `PASSPHRASE` in Cloudflare and tap Disconnect all.
- **Cost:** Cloudflare's free plan (100,000 requests a day) and Enable Banking's restricted mode are both free for this use.
