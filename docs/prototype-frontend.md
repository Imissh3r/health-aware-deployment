# Workload interface

The refined JavaScript and JSX interface at `dd3a6ab` is served under
`/ui/`. Use the [final guide](final-prototype.md) to select the environment
and run the frontend tests and build. Express can serve the API without
built assets. In that case the UI returns 404. For development, run
`npm run dev` from `apps/sample-app/ui` after installing dependencies.
The [Vite configuration](../apps/sample-app/ui/vite.config.js) uses
`http://127.0.0.1:5173/ui/` and proxies metadata and workload requests
to Nginx on port 38080. The static refined environment used port 38180.

## Reading the page

- **Observed metadata version** comes from `GET /` on page load and after
  a workload attempt. A route can change between responses.
- **Workload version** comes from the latest `GET /api/work` response.
  The page clears the previous result on submission and never substitutes
  the metadata version for a missing workload version.
- **Browser requests initiated** starts at zero on each page load. It advances
  once when an accepted submission initiates fetch, including attempts that
  fail, time out or abort. Metadata calls and overlapping clicks do not count.
  It survives a version switch within the page. Initiation alone cannot
  establish server receipt.
- **Application workload counter** displays a positive integer returned in
  `request`. Each process increments its own counter on entering the workload
  handler, including failed workloads, deployment checks and monitor probes.
  The value can jump between clicks, change on a route switch or reset on
  process restart. It is neither a unique request ID nor a browser total.

[App.jsx](../apps/sample-app/ui/App.jsx) guards against overlapping work
through the metadata refresh. The browser bypasses caching for both API
calls. Browser-observed duration spans fetch initiation through reading the
body, before JSON parsing. It includes network and proxy time. Server-side
histograms and experiment-driver measurements have separate boundaries.

A valid success, simulated HTTP 500 and database HTTP 503 have distinct
messages. The page distinguishes malformed responses, network failures,
eight-second timeouts and aborts. It omits unavailable fields, retains a
received HTTP status when available, and displays JSON formatted for reading
or non-JSON body text. The timeout applies separately to each fetch.

## Browser checklist

1. Open the UI with a cold cache. Check HTML, CSS and JavaScript, a zero
   browser count, the counter explanation and a clear console.
2. Use Tab and Enter, then the button. Check one workload per accepted action,
   fresh metadata, HTTP status, outcome, prominent workload version, duration
   and response body. Compare the returned counter with the displayed value.
3. Check a narrow viewport and keyboard access to the response. Reload with
   caching enabled. HTML revalidates and may return 304. Hashed assets can
   be reused for one year. Reload resets the browser counter.
4. Optionally simulate Offline only in the test tab. Check the counted attempt
   and network error, restore connectivity immediately and verify success.
   This exercises browser transport handling without a server fault.

The refined verification used the same image and matching HTML, JS and CSS
in both slots. Windows browser checks covered the stable route. For any new
pair of builds, check every referenced asset against both slots and the
proxy before switching traffic. A cached page may still request older hashes.
