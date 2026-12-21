# API testing server

A private dashboard for sending single or repeated requests to approved APIs. A worker on a separate machine sends each request through a NAT gateway, so the API sees one fixed address. Every request is traced to the person who sent it.

```
browser ──► dashboard ──► worker ──► NAT gateway ──► API
            SQLite file    secrets
            sign-in        policy checked again
```

## Try it on your computer

Requires Node.js 22.13 or later. For local development, set `LOCAL_ADMIN_EMAIL` and `LOCAL_ADMIN_PASSWORD` in `.env`. Use at least 12 characters and quote the password to preserve any # characters.

```
npm install
npm run dev
```

Open http://127.0.0.1:8080 and sign in with the local administrator email and password.

1. On **APIs**, enter a name, paste a URL such as `https://api.example.com/v1/orders/{orderId}`, choose a method and select **Add API**. Everything is saved in `data/apitest.db` (SQLite).
2. For POST, PUT, PATCH and DELETE routes, add the body fields the API expects, such as `phone` as Text. Only names and types are saved.
3. On **Send**, choose the API and route, fill in the values, review and send. You can add more body fields there, or select **Edit as JSON** to write the body yourself. Fields left blank are not sent. **Random** fills in a test value. Phone and email fields get reserved example values, so no real person is contacted.

To register many APIs at once, use **Import a Postman collection** on the **APIs** page. Export a collection (v2.1) from Postman, choose the environment and select the file. Each request becomes a route, path parameters (`:id` or `{{id}}`) become `{id}` placeholders, and the names and types of top-level JSON body fields are read in. Only the method, path and field names are taken — never header values, tokens or bodies. Fill in **Base URL** to register every endpoint under one host and ignore the hosts inside the file — so a collection supplies the endpoints and you choose where they point. Give it a path too, such as `https://api.example.com/api`, to put that prefix in front of every route (handy when the `/api` part lived in a Postman variable). Leave it empty to keep the hosts the file already has. Use the **Variables** box to supply any other `{{name}}` the paths rely on. Requests that are not HTTPS, point at an IP or an unknown host, or use a variable you did not provide are skipped and listed with the reason. As with manual registration, production write routes arrive disabled.

Local mode only listens on 127.0.0.1. It sends to staging APIs without a gateway and marks the network source "Not verified". Production requests stay blocked until a gateway is configured.

### Repeated requests

On **Send**, set **Request count** to 1–100 before review. The tab schedules identical requests through the worker with separate request IDs and audit entries. A write confirmation covers the full count, so repeated writes can create duplicate records. Keep the tab open. **Stop** cancels future requests and lets the current one finish.

The dashboard waits 6.1 seconds between responses and the next send. A dashboard rate refusal pauses the run for 61 seconds without counting a hit. API errors count toward the total. HTTP 429, rejected redirects, policy denials and transport failures stop the run. The result panel shows the latest response.

### Credentials

Create a file in `secrets/` that contains only the secret, for example `secrets/orders_token`. Then add a credential to the API with `orders_token` as its secret file name. Testers see the credential's name. The secret is read on the worker and is never stored in the database.

## Rules

| Area | Behavior |
|---|---|
| Destinations | Registered HTTPS host names only. Private, reserved and metadata addresses are refused when the connection is made. IPv4 only, because IPv6 would bypass the NAT gateway. |
| Environments | A host may be registered once per environment, so the same host can exist as both staging and production — each as its own API with its own routes, label and safeguards. Check the environment tag before sending: staging allows client-IP simulation and, in local mode, sends without a verified gateway. |
| Reads | GET works on enabled routes. |
| Writes | POST, PUT, PATCH and DELETE need the writer group, an enabled route and a confirmation, in both environments. New production write routes start disabled. |
| Headers | Only names an administrator permits. Forwarding, proxy, cookie and authorization headers can never be permitted. Browser headers are not passed on. |
| Limits | 10 requests per minute per tester, 15-second timeout, 1 MB response preview, 256 KB request body. No redirects and no retries. |
| Simulated IP | Staging only, sent in a header you choose. Addresses come from ranges reserved for documentation. The staging API must be set up to read that header. |
| Audit | Kept for 30 days and visible to administrators. Holds the person, time, environment, API name, route template, method, result, HTTP status, duration and request ID. |

The worker adds `X-Request-ID` to each request. Search for that ID in the edge log to find the same test.

## Deploy

Copy the project to both machines, run `npm ci --omit=dev`, and create `.env` from `.env.example` with that machine's section filled in.

- **Dashboard machine:** `npm run dashboard`, behind a private HTTPS proxy that passes `X-Forwarded-Proto`. Run one instance, because the database is a local file. Keep `data/` on a persistent, backed-up disk.
- **Worker machine:** `npm run worker`.

The network must provide what the application cannot:

- The worker has no public IP, and its only route to the internet is the NAT gateway.
- Only the dashboard can reach the worker's port.
- Traffic between the dashboard and worker carries request content. Use a private network, and put TLS in front of the worker if that network is shared.

Before each request, the worker asks `PATH_CHECK_URL` which address it sees. Unless the answer equals `GATEWAY_IP`, nothing is sent.

## Before launch

`npm test` runs the five release checks against local servers. These two need the deployed network:

- [ ] Source privacy: send a request and find its ID in the edge or CDN access log. Confirm it shows the gateway address.
- [ ] Safe failure: disconnect the NAT gateway and send a request. Confirm the result is "Network path unavailable" and the API log shows nothing.

The API owner confirms:

- [ ] Production routes
- [ ] Who is in the writer group
- [ ] Gateway address
- [ ] Operating limits
