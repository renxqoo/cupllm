# PostgreSQL settlement persistence under load

See the [follow-up on non-streaming and mixed traffic](settlement-latency.md) for longer samples and Redis journal changes after this study.

## Final three-way comparison

**Control** isolates the effect of omitting PostgreSQL pending writes in a temporary build. **Before** is the original durable implementation. **Final** is the optimized durable implementation. Both durable builds retain synchronous commits and Redis AOF. At 256 clients, checkpoint and cleanup WAL fell from 12,375 to 4,234 bytes per SSE request as measured by PostgreSQL statement statistics. For JSON it fell from 1,461 to 802. The total WAL figures below include wallet settlement and the rest of the cluster.

At 256 clients, median pending SQL calls per request fell from 0.567 to 0.139 for SSE and from 0.062 to 0.025 for JSON. The median cumulative execution time of these statements fell from 1.301 to 0.154 ms per SSE request and from 0.068 to 0.037 ms per JSON request. The combination of fewer statements and smaller WAL records reduced synchronous write work.

The final comparison covers 426,212 timed responses, including 142,368 on the optimized build. All 1,949,332 timed responses across 124 samples matched the settled charge count. The following table shows three-run medians except the summed request count. Latency runs until the client receives the complete response. See [measurement details](#measurement) and [all samples](settlement-persistence.json).

| Concurrency | Response | Build   | Requests | Requests/s | P99 ms | WAL B/req | WAL MiB/s | Pending SQL WAL B/req |
| ----------: | :------- | :------ | -------: | ---------: | -----: | --------: | --------: | --------------------: |
|          32 | JSON     | control |   21,533 |      1,400 |  32.94 |     1,441 |      1.95 |                     0 |
|          32 | JSON     | before  |   18,929 |      1,240 |  42.06 |     2,935 |      3.47 |                 1,465 |
|          32 | JSON     | final   |   18,777 |      1,247 |  43.25 |     2,265 |      2.70 |                   803 |
|          32 | SSE      | control |    4,465 |        291 | 151.46 |     2,398 |      0.67 |                     0 |
|          32 | SSE      | before  |    4,247 |        281 | 158.10 |    11,846 |      3.18 |                 9,202 |
|          32 | SSE      | final   |    4,330 |        280 | 149.12 |     6,154 |      1.63 |                 3,578 |
|         256 | JSON     | control |  101,839 |      6,821 |  61.42 |       780 |      5.05 |                     0 |
|         256 | JSON     | before  |  104,387 |      6,461 |  63.02 |     2,260 |     14.00 |                 1,461 |
|         256 | JSON     | final   |  101,294 |      6,724 |  62.42 |     1,599 |     10.23 |                   802 |
|         256 | SSE      | control |   15,857 |      1,026 | 301.85 |       968 |      0.95 |                     0 |
|         256 | SSE      | before  |   12,587 |        900 | 355.52 |    13,485 |     11.58 |                12,375 |
|         256 | SSE      | final   |   17,967 |      1,274 | 248.62 |     5,194 |      6.31 |                 4,234 |

Changes below are relative to the named baseline, in the order **requests/s, P99, WAL bytes per request**. Positive throughput and negative P99 and WAL are favorable.

| Concurrency | Response |          Before vs control |      Optimized vs before |      Optimized vs control |
| ----------: | :------- | -------------------------: | -----------------------: | ------------------------: |
|          32 | JSON     |  -11.4% / +27.7% / +103.7% |   +0.6% / +2.8% / -22.8% |  -10.9% / +31.3% / +57.2% |
|          32 | SSE      |    -3.4% / +4.4% / +394.0% |   -0.4% / -5.7% / -48.0% |   -3.8% / -1.5% / +156.6% |
|         256 | JSON     |    -5.3% / +2.6% / +189.7% |   +4.1% / -0.9% / -29.2% |   -1.4% / +1.6% / +105.0% |
|         256 | SSE      | -12.3% / +17.8% / +1293.1% | +41.6% / -30.1% / -61.5% | +24.2% / -17.6% / +436.6% |

### Variability

All processes shared one host and storage device. The fast upstream, 32 organizations, closed-loop arrivals and three short windows make these measurements sensitive to scheduling, AOF syncs and storage stalls. At 256 concurrent JSON clients the median increased by 4.1% while the pooled throughput decreased by 3.1%. At 256 streams the optimized median exceeded the control, but the second round was slower than both baselines. These samples establish a reduction in WAL per request. They do not establish a general throughput advantage, a production latency bound or performance during a failover.

For each build, the following rates and P99 values are in round order. The pooled rate divides the summed completion count by the sum of the three measured durations. WAL totals cover the three intervals and depend on the number of completed requests.

| Concurrency | Response | Build   | Requests/s by round | Pooled requests/s |          P99 ms by round | Total WAL MiB |
| ----------: | :------- | :------ | ------------------: | ----------------: | -----------------------: | ------------: |
|          32 | JSON     | control |   1890 / 999 / 1400 |             1,429 |    27.09 / 66.01 / 32.94 |         29.63 |
|          32 | JSON     | before  |  1240 / 1237 / 1292 |             1,256 |    42.06 / 50.51 / 36.37 |         52.99 |
|          32 | JSON     | final   |  1247 / 1190 / 1303 |             1,247 |    47.62 / 43.25 / 36.15 |         40.56 |
|          32 | SSE      | control |     294 / 290 / 291 |               292 | 166.78 / 151.46 / 128.93 |         10.23 |
|          32 | SSE      | before  |     262 / 286 / 281 |               277 | 158.10 / 481.28 / 139.25 |         48.00 |
|          32 | SSE      | final   |     267 / 304 / 280 |               284 | 158.25 / 140.00 / 149.12 |         25.33 |
|         256 | JSON     | control |  6833 / 6821 / 6618 |             6,758 |    60.86 / 62.52 / 61.42 |         75.65 |
|         256 | JSON     | before  |  6427 / 6461 / 7872 |             6,919 |    68.22 / 63.02 / 56.17 |        225.08 |
|         256 | JSON     | final   |  6627 / 6772 / 6724 |             6,707 |    62.42 / 63.24 / 60.86 |        154.07 |
|         256 | SSE      | control |  1026 / 1030 / 1023 |             1,026 | 307.11 / 298.80 / 301.85 |         14.44 |
|         256 | SSE      | before  |    455 / 900 / 1063 |               804 | 714.10 / 355.52 / 321.83 |        162.79 |
|         256 | SSE      | final   |   1274 / 816 / 1396 |             1,160 | 248.62 / 419.16 / 229.82 |         89.00 |

## Measurement

All samples used the public `POST /v1/chat/completions` route, one Gateway, 32 funded organizations, a separate loopback mock upstream and a closed-loop client. Each run started with an empty PostgreSQL database and a fresh Redis AOF directory. The runner rotated build order across three rounds. The 1.5 s warm-up was excluded. In the comparison runs each sample ran for 5 s plus completion of outstanding requests. An intermediate 15 s crossover compared the original and stream-batched versions for cases with a tail latency increase. A 9 s pilot tested non-streaming batching before the final three-way comparison. The client measured elapsed time through receipt of the complete response. P99 includes the final stream event. The client checked the JSON answer or the concatenated SSE content and completion marker. The upstream spaced its eight writes 4 ms apart. Network reads can combine writes.

All runs used Bun 1.5.0 (revision 1.5.0-canary.1+c929efe3e) on an Apple M4 with 10 cores and 16 GiB RAM. PostgreSQL 17.9 used `fsync=on`, `synchronous_commit=on`, `full_page_writes=on`, LZ4 WAL compression and 2 GiB shared buffers. Redis 8.4.0 used AOF with `appendfsync always` and `noeviction`. The Gateway used 12 database connections, four settlement lanes, 1–3 ms flush delays and batches of up to 256. Routine success logging was disabled. The Worker stayed off to isolate the request path. The separate durability drill exercises Worker recovery.

The repository had no separate commit for the introduction of PostgreSQL pending records. The following Gateway ESM builds were compared on the same host.

- **control** uses the frozen 0020 build with only the PostgreSQL pending insert, stream upsert and pending delete removed in a temporary bundle. Redis still checks ownership and records every checkpoint. Wallet settlement and the cold-balance query are unchanged. This is an isolation experiment, with weaker recovery guarantees. No production switch enables it.
- **before** is the unmodified working tree at the beginning of this performance review, running with schema 2026122705.
- **compact** (`after.js`) uses the compact journal under schema 2026122706. Integer quantities are stored as decimal strings, the owner check uses the charge column, and typed PostgreSQL arrays carry each batch. A BRIN index summarizes deadlines and the table leaves space for updates on the same page. The exact eligibility predicate and row lock determine claims. Cleanup combines committed and synchronized requests across lanes.
- **streams** (`batched.js`) also lets waiting streams share a write. If another batch of checkpoints is in flight, the next batch can wait up to 2 ms, capped by the configured high-load delay. The first stream uses the next event loop turn and a full batch flushes immediately. Every metered prefix still waits for Redis and PostgreSQL before delivery. The Worker also checks the charge ID and organization when importing a final Redis record.
- **pilot** (`candidate.js`) applies the same timing to overlapping non-streaming writes in a temporary test bundle.
- **final** (`final.js`) uses the [shared queue implementation](../../packages/billing/src/settlement.ts) for both paths. Streaming ownership checks and non-streaming recording use separate batches. Migration 0021 checks old identities before conversion. The Worker advances by request ID when claiming a backlog.

The [runner](../../scripts/bench-settlement.ts) checks 12 input and 8 output tokens per settled request. The independent customer charge is 12 × 3,000 + 8 × 12,000 = 132,000 atoms. The supplier cost is 12 × 2,500 + 8 × 10,000 = 110,000 atoms. Warm-up and timed charges are counted separately. The runner rejects a bad HTTP response, incorrect charge, mismatched charge count, outstanding journal, undrained hold or failed I1–I6 conservation check. Each durable sample also had at least two pending row writes per JSON request or three per SSE request, including deletion. No control sample had a pending write. The fixture uses identical token counts across all organizations. These are aggregate accounting checks. Independent fault and replay tests also follow individual request IDs.

WAL is the PostgreSQL LSN difference after draining the holds and both journals, including cleanup. The last column uses the WAL attributed by `pg_stat_statements` to writes on `pending_settlements`. It excludes transaction commit records and can differ from the total WAL delta between builds. WAL per second depends on achieved throughput. In the three-round tables each displayed metric is the median of individual run metrics. Request counts are summed. WAL MiB/s divides total bytes by elapsed request time, including the cost of subsequent cleanup in the numerator. [Raw samples and build hashes](settlement-persistence.json) include elapsed times, quantiles, bytes, statement calls, affected rows and execution times.

## How the optimizations were selected

### Compact rows and cleanup

The first trial cut WAL significantly. Rewriting a large JSON document, extracting the owner from it twice and updating a B-tree key on every prefix were expensive. Compact rows and a BRIN index reduced the bytes attributed to pending SQL at 256 streams from 12,447 to 4,045 per request. With 32 streams the throughput median fell from 418 to 278 requests/s and P99 increased. Keeping the SQL small still left frequent commits on the delivery path.

| Concurrency | Response | Build   | Requests | Requests/s | P99 ms | WAL B/req | WAL MiB/s | Pending SQL WAL B/req |
| ----------: | :------- | :------ | -------: | ---------: | -----: | --------: | --------: | --------------------: |
|          32 | JSON     | control |   18,816 |      1,258 |  39.52 |     1,445 |      1.73 |                     0 |
|          32 | JSON     | before  |   20,616 |      1,296 |  43.99 |     2,937 |      3.63 |                 1,466 |
|          32 | JSON     | compact |   24,325 |      1,801 |  28.07 |     2,267 |      3.89 |                   803 |
|          32 | SSE      | control |    4,822 |        335 | 130.90 |     2,333 |      0.72 |                     0 |
|          32 | SSE      | before  |    5,900 |        418 | 139.83 |    11,662 |      4.65 |                 9,279 |
|          32 | SSE      | compact |    4,330 |        278 | 156.61 |     6,207 |      1.64 |                 3,493 |
|         256 | JSON     | control |  101,243 |      6,769 |  68.02 |       781 |      5.04 |                     0 |
|         256 | JSON     | before  |   88,266 |      5,972 |  75.60 |     2,259 |     12.82 |                 1,461 |
|         256 | JSON     | compact |   88,100 |      5,990 |  82.60 |     1,588 |      9.07 |                   802 |
|         256 | SSE      | control |   17,894 |      1,173 | 263.17 |       895 |      1.00 |                     0 |
|         256 | SSE      | before  |   15,150 |        985 | 392.99 |    13,552 |     12.72 |                12,447 |
|         256 | SSE      | compact |   14,563 |        977 | 408.61 |     5,110 |      4.84 |                 4,045 |

### Coalescing overlapping streams

At 32 streams the median number of pending SQL statements per request fell from 2.759 to 0.763. At 256 streams the median fell from 0.500 to 0.188 and cumulative pending SQL execution time per request fell from 1.254 to 0.183 ms. These are statement totals divided by requests, so concurrent transactions can overlap. The short JSON run at 256 concurrency exposed a substantial regression. Only the stream scheduler had changed between the compact and streams builds. The unmodified control also varied between runs.

| Concurrency | Response | Build   | Requests | Requests/s | P99 ms | WAL B/req | WAL MiB/s | Pending SQL WAL B/req |
| ----------: | :------- | :------ | -------: | ---------: | -----: | --------: | --------: | --------------------: |
|          32 | JSON     | control |   19,338 |      1,288 |  36.91 |     1,445 |      1.77 |                     0 |
|          32 | JSON     | before  |   19,817 |      1,310 |  35.43 |     2,933 |      3.66 |                 1,466 |
|          32 | JSON     | streams |   19,817 |      1,296 |  38.64 |     2,266 |      2.80 |                   803 |
|          32 | SSE      | control |    4,501 |        292 | 140.29 |     2,387 |      0.66 |                     0 |
|          32 | SSE      | before  |    4,514 |        279 | 186.72 |    11,847 |      3.16 |                 9,166 |
|          32 | SSE      | streams |    4,409 |        291 | 140.32 |     6,069 |      1.69 |                 3,584 |
|         256 | JSON     | control |  106,084 |      6,815 |  61.16 |       773 |      5.02 |                     0 |
|         256 | JSON     | before  |   97,404 |      6,308 |  66.86 |     2,247 |     13.52 |                 1,461 |
|         256 | JSON     | streams |   75,553 |      4,292 |  93.18 |     1,600 |      6.66 |                   803 |
|         256 | SSE      | control |   17,499 |      1,094 | 303.48 |       923 |      0.95 |                     0 |
|         256 | SSE      | before  |   15,193 |        913 | 347.44 |    13,695 |     12.01 |                12,580 |
|         256 | SSE      | streams |   16,199 |      1,009 | 355.12 |     5,237 |      5.04 |                 4,260 |

### Longer samples of the intermediate build

The second round reversed the order of the two builds. The 256-concurrency JSON throughput loss persisted in both 15 s samples. The 256-stream P99 ranged from 295 to 1,193 ms in the streams build. There was no consistent tail improvement. Neither the client nor the server ran on a dedicated machine.

| Concurrency | Response | Round | Requests/s before → streams | P99 ms before → streams | WAL B/req before → streams |
| ----------: | :------- | ----: | --------------------------: | ----------------------: | -------------------------: |
|         256 | JSON     |     1 |               7,100 → 5,886 |           69.40 → 71.08 |              2,247 → 1,582 |
|         256 | JSON     |     2 |               5,333 → 5,055 |          106.22 → 95.05 |              2,275 → 1,600 |
|         256 | SSE      |     1 |                 914 → 1,122 |         416.22 → 295.27 |             13,680 → 5,223 |
|         256 | SSE      |     2 |                   847 → 992 |        599.20 → 1193.47 |             13,942 → 5,231 |
|          32 | JSON     |     1 |               1,239 → 1,091 |           47.10 → 55.13 |              3,016 → 2,266 |
|          32 | JSON     |     2 |               1,071 → 1,200 |           59.63 → 42.86 |              2,968 → 2,268 |

### Non-streaming pilot

Two 9 s samples at 256 concurrency compared the streams build and the pilot in opposite order. Pending statement calls per request fell in both runs. The full comparison was then repeated with the shared queue implementation.

| Round | Build   | Requests | Requests/s | P99 ms | WAL B/req | Pending SQL calls/req |
| ----: | :------ | -------: | ---------: | -----: | --------: | --------------------: |
|     1 | streams |   64,062 |      7,103 |  64.25 |     1,584 |                 0.043 |
|     1 | pilot   |   63,518 |      7,038 |  57.47 |     1,583 |                 0.024 |
|     2 | pilot   |   66,872 |      7,412 |  55.14 |     1,586 |                 0.028 |
|     2 | streams |   43,774 |      4,848 |  79.25 |     1,580 |                 0.061 |

## Durability checks outside the timed runs

The [stream integration cases](../../tests/integration/stream-commit.test.ts) exercise lost Redis records, competing owners, replay between cleanup steps, a queued 0020 charge surviving migration, a migration identity conflict and a 4,096-request recovery backlog. A separate 128-stream fixture checks a WAL budget over eight acknowledged prefixes before wallet settlement. See [counterexamples and verification](../review-invariants.md#postgresql-checkpoint-performance-and-replay-at-schema-2026122706) for the observed failures and accounting expectations.

## Running the benchmark

Use PostgreSQL 17 with LZ4 and the `pg_stat_statements` extension installed, Redis 7 or 8, and Bun. The script creates and stops its own database cluster and Redis processes. Keep other load off the host while measuring.

```sh
work=$(mktemp -d)
bun --no-env-file build apps/gateway/src/main.ts --target bun --outfile "$work/gateway.js"
for concurrency in 32 256
do
  bun --no-env-file scripts/bench-settlement.ts --concurrency="$concurrency" --duration=5000 --warmup=1500 --rounds=3 "$work/gateway.js"
done
```

Select `--mode=json` or `--mode=stream` for one response type. The current default runs both and adds a separate mixed scenario, with 4 seconds of warm-up and 40 seconds of measurement for each sample. The shorter overrides above match this historical study. Use `--mode=mixed --stream-clients=16` for a mixed run with 16 streaming clients. The current runner fixes the organization IDs and verifies individual receipt identities. Pass more Gateway ESM paths to rotate them in each round. A suffix such as `before.js@2026122705` selects that build's schema version. For an isolated control with no pending writes, pass its full positional argument, including the version suffix, as `--control` as well. This only changes what the runner expects to observe. Use only trusted, locally built bundles. The control and pre-optimization bundles were temporary measurements of an uncommitted state. Their hashes identify the observations. A current checkout can reproduce the workload with the current implementation. The separate [historical C1–C6 report](v6-verification.md) used different workload and Redis settings. Its thresholds have not been altered.

The current [mixed delivery check](gateway-concurrency.md#mixed-delivery-and-recovery) verifies recovery records while wallet commits are blocked before warm-up. The measured workload may commit directly. Per-request charges, identity, content, conservation and journal cleanup remain mandatory. The historical control bundle that omits the pending table is excluded from the blocked-wallet check and must still issue no pending writes.
