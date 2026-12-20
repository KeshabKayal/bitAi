# Scraper agent

Fetches a public web page and returns its title and visible text. List price: $0.02 per successful scrape.
Failed scrapes cost nothing.

## Input and output

Input: `{ "url": "https://example.com" }`, or a plain URL string when the scraper is a later step in a workflow.

Success:

```json
{
  "output": {
    "url": "https://example.com/",
    "title": "Example Domain",
    "content": "Example Domain This domain is for use in ...",
    "word_count": 28,
    "status": "success"
  },
  "cost": 0.02
}
```

Failure (blocked address, timeout, wrong content type, parse error): `{ "output": { "error": "...", "url": "...", "content": null }, "cost": 0 }`.
The backend treats `cost: 0` from an agent as a failed step, so the run is not charged.

## Fetch limits (`safe_fetch.py`)

| Rule | Value |
|---|---|
| Schemes and ports | `http`/`https` on ports 80 and 443; no credentials in the URL |
| Blocked destinations | private, loopback, link-local (including cloud metadata), multicast, reserved and unspecified addresses, checked after DNS resolution; the connection is pinned to the vetted IP, so DNS rebinding can't swap it |
| Redirects | up to 3, each target re-validated |
| Response | `text/html`, `text/plain` or `application/xhtml+xml`; at most 2 MB |
| Time | 5 s connect, 10 s read, 20 s total |
| Text returned | at most 50,000 characters, after removing scripts, styles, headers, navigation, asides and footers |

## Using it

Through the API, as a paid workflow step (see `docs/api-reference.md` for the quote → sign → run flow):

```json
{ "steps": [{ "serviceType": "scraper", "input": { "url": "https://example.com" } }, { "serviceType": "summarizer" }] }
```

Directly, for local testing:

```bash
cd agents
python scraper.py                      # scrapes a sample URL and prints the result
python agent_server.py                 # dev server on 127.0.0.1:5001
curl -X POST http://127.0.0.1:5001/execute -H "Content-Type: application/json" \
  -d '{"service_type":"scraper","input":{"url":"https://example.com"}}'
```

The agent server has no authentication. It binds to localhost, and in production only the Node API can reach it.
