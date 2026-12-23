# Superz Digital Store — Render Hosting

Digital product selling website: Reel-to-Sale Playbook (₹499),
AI Product Photo Pack (₹999/10 images), UGC Reels (₹1,500/week).
Order buttons open Instagram DM @superz.in.

## Continuous running — the important part

Render free hosting has two kinds of service:

1. **Static Site (recommended for this store)** — served from a CDN,
   **never sleeps, always running**. No keep-alive trick needed.
   This is what `render.yaml` creates.
2. **Web Service** — free plan sleeps after 15 minutes without traffic
   and takes about a minute to wake. YouTube tutorials fix this with a
   keep-alive ping: UptimeRobot (every 5 min) or cron-job.org
   (every 10 min) hitting the site URL / `/health` endpoint.
   Note: free plan gives 750 instance hours/month, enough for exactly
   one service kept awake 24/7.

This store is just HTML, so Option 1 is better in every way:
faster, always on, no ping service, no hours limit worry.

## Deploy on Render (Static Site)

Render deploys from a Git repository (GitHub/GitLab/Bitbucket).
There is no direct file-upload deploy.

1. Put this folder in a GitHub repo (e.g. `superz-digital-store`).
2. Go to dashboard.render.com → sign up / log in with your email.
3. Click **+ New → Static Site**, connect the repo.
4. Settings:
   - Branch: `main`
   - Build Command: leave empty (or `echo ok`)
   - Publish Directory: `public`
5. Click **Deploy Static Site**. You get a `*.onrender.com` URL.
6. Every push to the repo auto-deploys the update.

Or use the Blueprint: **+ New → Blueprint**, select the repo,
Render reads `render.yaml` and creates the static site.

## Option B: Web Service + keep-alive (only if backend is added later)

1. **+ New → Web Service**, connect the same repo.
2. Runtime: Node · Build Command: empty · Start Command: `node server.js`
3. Plan: Free. Health check path: `/health`
4. Keep it awake:
   - UptimeRobot: free account → Add Monitor → HTTP(s) →
     URL `https://YOUR-SITE.onrender.com/health` → interval 5 minutes.
   - Or cron-job.org: free account → Create cronjob →
     same URL → every 10 minutes.
5. `server.js` already serves the store and answers `/health`.

## Changing products/prices

Edit `public/index.html` (product cards are in the `#products` section),
push to GitHub, Render redeploys automatically.
To add a real payment link later (Razorpay/Gumroad/Instamojo),
replace the `https://ig.me/m/superz.in` button links with the payment URL.
