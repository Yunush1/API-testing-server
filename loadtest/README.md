# Spike / load testing

This is **separate from the dashboard** on purpose. The dashboard sends single, audited requests; this
folder uses [k6](https://k6.io) to generate load for capacity testing your own backend. Keeping them
apart means the dashboard's one-request-at-a-time guarantees stay intact.

## 1. Install k6

- **Windows:** `winget install k6` (or `choco install k6`)
- **WSL / Ubuntu:**
  ```
  sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
    --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
  echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
    | sudo tee /etc/apt/sources.list.d/k6.list
  sudo apt-get update && sudo apt-get install k6
  ```

## 2. Build the endpoint list from your collection

```
node loadtest/from-collection.mjs <collection.json> --base https://api.example.com/api
```

This writes `loadtest/endpoints.json` (GET only by default), reusing the dashboard's own parser, so the
paths match what the dashboard registers. Add `--writes` to include POST/PUT/PATCH/DELETE — but read the
safety note below first. You can also hand-write `endpoints.json`:

```json
[
  { "method": "GET", "path": "/api/health" },
  { "method": "GET", "path": "/api/matching/ashtakoot" }
]
```

## 3. Run the spike

```
k6 run -e BASE_URL=https://staging.example.com loadtest/spike.js
```

The profile is: 30s warm-up → **10s sudden surge to peak** → hold 1m → drop → recover. Tune with env vars:

| Variable | Default | Meaning |
|---|---|---|
| `BASE_URL` | — (required) | Where to send the load |
| `PEAK_VUS` | `200` | Virtual users at the top of the spike |
| `TOKEN` | — | Bearer token for protected routes (else they return 401) |
| `PARAM_VALUE` | `1` | Fills `{placeholders}` in paths |
| `WARMUP` `RISE` `HOLD` `FALL` `RECOVER` | `30s` `10s` `1m` `10s` `30s` | Stage durations |
| `SLEEP` | `0.5` | Pause per iteration (seconds) |

k6 prints the result and **fails the run** if the thresholds in `spike.js` are breached
(`http_req_failed < 1%`, `p95 < 800ms`, `p99 < 2s`). Set those to your own SLOs.

## Safety — read before you run

- **Start small.** Begin with a low `PEAK_VUS` (e.g. 20) and climb. A spike test is meant to stress one
  system you own, not to flood it blindly.
- **Prefer staging, or a maintenance window.** Spiking live production at peak can cause the very outage
  you're trying to prevent. Test an environment that mirrors production where you can.
- **Never spike real OTP / SMS / email / payment endpoints.** Each hit sends a real message or charge —
  thousands of them means a huge bill and texts to real phones. These are GET-excluded by default; if you
  include writes, point them at a **mock** provider (a staging build whose SMS/payment integration is
  stubbed), never the live send path.
- **Only test what you're authorized to.** This is for your own backend.
