# Non-streaming latency under mixed settlement load

The largest repeatable waits were in Redis journal writes and post-commit balance synchronization. Shortening each Redis item reduced both, especially when stream checkpoints shared the connection. Long synchronous storage stalls remain visible. The total throughput gain in these runs includes differences in the number and duration of such stalls.

In the 256-client JSON workload, the two baseline runs completed 5,719 requests/s combined and the compact runs completed 6,693 requests/s. In five-second windows with no reported AOF flush of 100 ms or more, the corresponding median rates were much closer at 6,481 and 6,632 requests/s. In the same subset for the equal-client mix, median JSON rates were 2,730 and 3,200 requests/s. See the [sensitivity comparison](#sensitivity-to-large-storage-stalls) for sample counts.

**The 192/64 mix had a worse JSON tail.** P99 fell from 72.2 to 58.3 ms in round one but rose from 104.1 to 158.7 ms in round two. In the latter round, JSON throughput was nearly unchanged at 3,787 versus 3,776 requests/s while SSE rose from 241 to 306. A 187 ms AOF flush overlapped the worst compact window. Five other compact windows exceeded 100 ms P99 and the baseline also had a 199 ms flush. A single pause does not explain this regression. It remains in the comparison below.

All 2,276,267 timed responses (2,153,268 JSON and 122,999 SSE) across 16 runs and 112 windows matched their expected charges. The compact build served 1,217,457 of those responses. No run had remaining holds, pending settlements or an accounting audit discrepancy. The [measurement details](#measurement-and-accounting) describe these checks and their limits.

## Completed responses

Arrows show baseline to compact. Both per-run P99 values are shown in round order. The final two columns summarize P99 across the five-second windows for each build.

| Clients JSON / SSE | Type |    Requests/s | Δ rate | P99 per run, baseline (ms) | P99 per run, compact (ms) | Median window P99 (ms) | Worst window P99 (ms) |
| -----------------: | :--- | ------------: | -----: | -------------------------: | ------------------------: | ---------------------: | --------------------: |
|             32 / 0 | JSON |   993 → 1,150 | +15.9% |               143.7 / 52.3 |               73.3 / 44.6 |            60.5 → 43.6 |         451.1 → 117.2 |
|            256 / 0 | JSON | 5,719 → 6,693 | +17.0% |               77.1 / 160.1 |               59.3 / 88.6 |            85.3 → 74.1 |         510.4 → 389.1 |
|           192 / 64 | JSON | 4,536 → 4,864 |  +7.2% |               72.2 / 104.1 |              58.3 / 158.7 |            79.6 → 92.8 |         193.5 → 297.2 |
|           192 / 64 | SSE  |     289 → 350 | +21.2% |              264.7 / 521.2 |             232.4 / 397.7 |          298.1 → 267.0 |         700.0 → 500.1 |
|          128 / 128 | JSON | 2,653 → 3,145 | +18.6% |               117.0 / 86.9 |               94.8 / 67.3 |           105.0 → 80.1 |         472.9 → 131.2 |
|          128 / 128 | SSE  |     474 → 580 | +22.3% |              516.0 / 394.2 |             395.9 / 321.3 |          372.2 → 313.9 |         911.5 → 698.4 |

## Where requests wait

The [settlement lanes](../../packages/billing/src/settlement.ts) batch wallet transactions by organization. A lane waits for post-commit quota synchronization before it can serve the next batch. Recording the recovery copy to Redis and then PostgreSQL can overlap the wallet work. The Redis journal and quota synchronization [share a connection](../../packages/billing/src/quota-redis.ts). Sending full field names on every record adds traffic to this connection and to the synchronous append-only file. SSE adds repeated checkpoint writes while JSON requests compete for the same resources.

A separate instrumented experiment ran for 30 seconds per build and workload at 256 clients. These values are the median of the means for one-second intervals 5 through 33 with completed batches, in milliseconds. Stage measurements include client-side waits. Queue and enqueue-to-sync times are per request, other I/O times are per operation or batch. Work overlaps, so adding the rows would double-count time.

| Stage                             | JSON baseline | JSON compact prototype | 128 JSON + 128 SSE baseline | 128 JSON + 128 SSE compact prototype |
| :-------------------------------- | ------------: | ---------------------: | --------------------------: | -----------------------------------: |
| Redis final journal HSET          |         15.48 |                  10.44 |                       14.62 |                                12.00 |
| PostgreSQL final pending write    |          4.03 |                   4.00 |                        3.07 |                                 3.18 |
| Wait for a settlement lane        |          5.80 |                   5.57 |                       11.22 |                                 7.34 |
| PostgreSQL wallet batch           |          7.36 |                   6.98 |                        7.07 |                                 6.46 |
| Post-commit quota synchronization |         11.86 |                  10.00 |                       17.32 |                                12.91 |
| Enqueue to synchronized balance   |         25.15 |                  22.91 |                       35.93 |                                26.58 |
| Redis reservation batch           |          8.70 |                   9.04 |                       14.12 |                                10.23 |
| Redis stream checkpoint batch     |             – |                      – |                       17.73 |                                13.70 |

These measurements point to Redis write pressure and the resulting wait between batches as a repeatable cost. The PostgreSQL final pending write varied little between builds. The [shared codec](../../packages/billing/src/settlement-codec.ts) reuses the existing PostgreSQL field order in Redis, keeps the request, organization and charge identities, and encodes big integers as decimal strings. The recovery deadline and stream owner remain outside the item for the Redis scripts. The PostgreSQL schema, wallet transaction, stream acknowledgment rule, cleanup order and durability settings stay unchanged.

[Regression tests](../../tests/integration/settlement-retry-cases.ts) failed the 700-byte fixture limit on the earlier writer with 977 bytes for an answer or final checkpoint and 1,025 bytes for an open prefix. They check all three cases via Redis HSTRLEN and recovery, including an amount above the safe JavaScript integer range, nested pricing evidence, zero quantities, the recovery deadline and a second replay. The bound applies only to this fixture. The reader also recovers existing named Redis items that might hold the only copy after an outage. Follow the [upgrade checks](../operations.md#upgrade-checks-for-settlement-recovery) even if migration 0021 is already installed. An older Worker can quarantine a new item.

Two earlier exploratory changes were discarded. Starting another wallet batch during quota synchronization yielded 6,369 JSON requests/s versus 6,565 in the pilot baseline. A separate Redis journal connection yielded 5,850 requests/s and one journal write took 10.48 seconds. Neither experiment justified changing the ordering or adding another connection. Pilot durations and organization IDs varied. They are excluded from the comparison.

## Why the tail still moves

In the instrumented mixed baseline, Redis reported synchronous AOF flush events of 1,054 and 1,691 ms near the end. The rewrite count stayed at four across the stall and the samples showed no active rewrite. PostgreSQL wallet and pending writes also took up to 2.58 seconds and Redis admission and checkpoint calls took over 2.7 seconds. The Gateway's 10 ms timer overshot by less than 3 ms in the affected intervals. A rewrite or a stalled JavaScript event loop alone cannot explain that episode. A storage stall can block multiple operations, which then hold up queued batches. All processes shared the same host. The measurements cannot distinguish a device or operating-system stall from contention between the two databases.

Each row below pairs the worst five-second JSON completion window with the largest Redis `aof-fsync-always` event in any overlapping wall-clock second. Redis records a peak per second at 1 ms resolution above the monitoring threshold. A zero means no reported event. An event may occur across a window boundary and requests can finish later. This is evidence of co-occurrence only. Each P99.9 uses the entire run.

| JSON / SSE | Run | Build    | JSON P99.9 ms | SSE P99.9 ms | Worst JSON window, seconds | JSON P99 ms | Peak AOF fsync in window, ms |
| ---------: | --: | :------- | ------------: | -----------: | -------------------------: | ----------: | ---------------------------: |
|     32 / 0 |   1 | baseline |        1230.9 |            – |                    10–15.0 |       451.1 |                         1065 |
|     32 / 0 |   1 | compact  |         136.2 |            – |                    10–15.0 |       117.2 |                           85 |
|     32 / 0 |   2 | compact  |          58.4 |            – |                    10–15.0 |        50.8 |                          242 |
|     32 / 0 |   2 | baseline |          71.5 |            – |                      0–5.0 |        70.5 |                          280 |
|    256 / 0 |   1 | baseline |         114.5 |            – |                    30–35.0 |        85.2 |                           11 |
|    256 / 0 |   1 | compact  |         106.7 |            – |                    35–40.0 |        78.8 |                           17 |
|    256 / 0 |   2 | compact  |         389.2 |            – |                    35–40.0 |       389.1 |                          350 |
|    256 / 0 |   2 | baseline |         552.7 |            – |                    15–20.0 |       510.4 |                          337 |
|   192 / 64 |   1 | baseline |          98.5 |        305.9 |                    15–20.0 |        81.6 |                           19 |
|   192 / 64 |   1 | compact  |          94.0 |        249.4 |                    20–25.0 |        79.8 |                           17 |
|   192 / 64 |   2 | compact  |         308.8 |        525.2 |                     5–10.0 |       297.2 |                          187 |
|   192 / 64 |   2 | baseline |         253.6 |        700.0 |                      0–5.0 |       193.5 |                          199 |
|  128 / 128 |   1 | baseline |         488.3 |        911.5 |                      0–5.0 |       472.9 |                          349 |
|  128 / 128 |   1 | compact  |         193.5 |        491.9 |                    25–30.0 |       131.2 |                          145 |
|  128 / 128 |   2 | compact  |         127.4 |        698.4 |                      0–5.0 |        85.8 |                          365 |
|  128 / 128 |   2 | baseline |         143.8 |        456.3 |                    35–40.2 |       143.7 |                           25 |

### Sensitivity to large storage stalls

This secondary comparison groups all five-second windows by whether an overlapping Redis AOF flush reached 100 ms. The cutoff highlights long pauses in this sample. It was chosen after observing spikes and is not a service target. Each cell reports window counts or medians across windows for JSON traffic only. The groups differ in size and storage load. Conditioning on a measured outcome cannot isolate a causal effect.

| JSON / SSE | Build    | Below 100 ms, windows | JSON RPS | JSON P99 ms | At least 100 ms, windows | JSON RPS | JSON P99 ms |
| ---------: | :------- | --------------------: | -------: | ----------: | -----------------------: | -------: | ----------: |
|    256 / 0 | baseline |                    11 |    6,481 |        81.0 |                        5 |    4,488 |       377.8 |
|    256 / 0 | compact  |                    15 |    6,632 |        73.3 |                        1 |    4,797 |       389.1 |
|     32 / 0 | baseline |                     9 |    1,159 |        51.9 |                        3 |      894 |        94.0 |
|     32 / 0 | compact  |                    10 |    1,208 |        42.7 |                        2 |    1,020 |        75.3 |
|  128 / 128 | baseline |                    15 |    2,730 |        99.4 |                        1 |    2,248 |       472.9 |
|  128 / 128 | compact  |                    14 |    3,200 |        77.1 |                        2 |    2,742 |       108.5 |
|   192 / 64 | baseline |                    10 |    5,008 |        77.5 |                        2 |    3,348 |       145.6 |
|   192 / 64 | compact  |                    11 |    5,723 |        79.8 |                        1 |    3,773 |       297.2 |

### Additional 60-second diagnostic for the 192/64 mix

The second round's high JSON P99 prompted a separate test of both final bundles with per-stage timing enabled. The compact build ran first, then baseline. Both used 4 seconds of warm-up and 60 seconds of measurement. All 489,336 additional responses matched their charges and passed the same accounting checks. This one pair did not reproduce the direction of the regression. Its results are excluded from the main rates.

| Build    | JSON RPS | JSON P99 ms | SSE RPS | SSE P99 ms | Max AOF fsync ms | Journal HSET ms | Lane wait ms | Wallet batch ms | Quota sync ms |
| :------- | -------: | ----------: | ------: | ---------: | ---------------: | --------------: | -----------: | --------------: | ------------: |
| Baseline |    2,666 |       125.7 |     165 |      547.5 |               46 |           32.51 |        21.97 |            6.57 |         28.65 |
| Compact  |    4,955 |        88.2 |     351 |      289.0 |               76 |           10.46 |         5.81 |            7.34 |         10.55 |

The last four columns use medians of the one-second means after warm-up. Both builds averaged about 25 items per batch by this measure. Despite the smaller peak AOF flush, baseline spent more time waiting for Redis and queued settlement. In the compact build's slowest second by enqueue-to-sync P99, wallet transaction P99 reached 71.7 ms, quota synchronization 65.0 ms and the final pending write 17.9 ms. Slow intervals can therefore involve both databases even without a 100 ms Redis event. Endpoint timings alone cannot assign the original uninstrumented regression to one operation.

## PostgreSQL and Redis activity

The compact build did not reduce PostgreSQL WAL per response. Across both runs of each type the weighted figures rose from 2,271 to 2,333 bytes at 32 JSON clients, 1,588 to 1,591 at 256 JSON clients, 1,816 to 1,841 at 192/64, and 2,194 to 2,203 at 128/128. Higher completion rates also raise WAL per second. In the 192/64 mix the proportion of completed streams increased from 6.0% to 6.7%.

WAL bytes use the cluster WAL position difference through draining, including cleanup and background activity, divided by timed responses or elapsed client time. Mixed WAL per response depends on the fraction of completed streams. PostgreSQL WAL write time is a cumulative counter delta and can include reporting lag. The host used `open_datasync`, which accounts for synchronous writes in write time and can leave the separate sync counter at zero. Redis rewrite counts are deltas during each sample.

| Clients JSON / SSE | Run | Build    | Requests | Total RPS | WAL B/req | WAL MiB/s | AOF rewrites | Max AOF fsync ms | PG WAL write ms |
| -----------------: | --: | :------- | -------: | --------: | --------: | --------: | -----------: | ---------------: | --------------: |
|             32 / 0 |   1 | baseline |   25,636 |       854 |     2,269 |      1.85 |            1 |             1065 |           2,230 |
|             32 / 0 |   1 | compact  |   32,978 |     1,099 |     2,312 |      2.42 |            1 |              241 |           1,913 |
|             32 / 0 |   2 | compact  |   36,095 |     1,202 |     2,352 |      2.70 |            1 |              242 |           2,272 |
|             32 / 0 |   2 | baseline |   33,986 |     1,132 |     2,272 |      2.45 |            1 |              280 |           2,174 |
|            256 / 0 |   1 | baseline |  263,044 |     6,571 |     1,580 |      9.90 |            8 |               49 |             553 |
|            256 / 0 |   1 | compact  |  302,537 |     7,558 |     1,581 |     11.39 |            7 |               17 |           1,531 |
|            256 / 0 |   2 | compact  |  233,307 |     5,829 |     1,604 |      8.92 |            5 |              350 |           2,618 |
|            256 / 0 |   2 | baseline |  194,955 |     4,868 |     1,599 |      7.43 |            6 |              337 |           2,436 |
|           192 / 64 |   1 | baseline |  169,075 |     5,622 |     1,809 |      9.70 |            7 |               36 |             537 |
|           192 / 64 |   1 | compact  |  190,827 |     6,347 |     1,811 |     10.96 |            6 |               25 |           1,745 |
|           192 / 64 |   2 | compact  |  122,952 |     4,082 |     1,889 |      7.35 |            4 |              187 |           1,842 |
|           192 / 64 |   2 | baseline |  121,275 |     4,028 |     1,825 |      7.01 |            5 |              199 |           1,846 |
|          128 / 128 |   1 | baseline |  122,657 |     3,061 |     2,166 |      6.32 |            7 |              349 |             840 |
|          128 / 128 |   1 | compact  |  137,407 |     3,429 |     2,188 |      7.15 |            6 |              145 |           3,014 |
|          128 / 128 |   2 | compact  |  161,354 |     4,020 |     2,216 |      8.50 |            7 |              365 |           2,079 |
|          128 / 128 |   2 | baseline |  128,182 |     3,192 |     2,221 |      6.76 |            7 |               25 |           2,077 |

## Measurement and accounting

The [runner](../../scripts/bench-settlement.ts) used one local Gateway with four settlement lanes, batches up to 256, 1–3 ms flush delays and a pool of 12 PostgreSQL connections. A loopback [mock](../../scripts/bench-prod-mock.ts) served Chat Completions for 32 fixed organization IDs. JSON returned `ok`. SSE sent eight letters with a requested 4 ms gap between frames, a usage trailer and `[DONE]`. Clients checked complete answers and recorded time from request start through reading the entire body. SSE latency measures completion rather than time to first token.

Each client kept one request outstanding. Mixed groups fix client counts, so the faster type completes a larger share of the traffic. Closed-loop load drops during a stall. These tests cannot predict an open-loop queue, a particular production request mix or a remote model's response time.

- Machine shared by client, mock, Gateway, PostgreSQL and Redis, with no Worker during measurement. Apple M4, 10 cores, 16 GiB, Darwin 25.5.0 arm64, Bun 1.5.0-canary.1+c929efe3e.
- PostgreSQL 17.9 with 2 GiB shared buffers, LZ4 WAL compression, `fsync`, `full_page_writes` and `synchronous_commit` on. Redis 8.4.0 used AOF, `appendfsync always`, `noeviction` and a 1 ms latency monitor threshold.
- Both Gateway builds use the durable design from the [earlier study](settlement-persistence.md) at schema 2026122706. Baseline writes named items to Redis. Compact writes ordered items. Each scenario used a fresh PostgreSQL cluster with a new database, Redis, mock and Gateway for each sample. Run order was baseline, compact, compact, baseline. Warm-up lasted four seconds and drained before timing. JSON at 32 clients and mixed at 192/64 ran for 30 seconds each. JSON at 256 clients and mixed at 128/128 ran for 40 seconds each. Clients finished outstanding requests after the cutoff.
- Rates divide total completions by total elapsed time across the two runs of each build. Each run's P99 comes from its own response samples. Window statistics use separate five-second completion buckets with outstanding completions in the last bucket. No slow runs were discarded. With two runs per build and scenario, observed changes include host variability.
- The client collected unique response request IDs through warm-up and measurement. After timing, the runner matched each once to the expected organization and API key in PostgreSQL. Every charge had to be settled with 12 input tokens, 8 output tokens, 132,000 customer atoms and 110,000 supplier USD atoms. It checked for drained holds and empty pending stores, checked aggregate pending writes of at least twice the timed response count plus one per timed SSE response, and ran the I1–I6 audit. Aggregate write counts cannot prove that every prefix survived a crash. The [stream integration tests](../../tests/integration/stream-commit.test.ts) and [durability drill](../../scripts/verify-durability.ts) exercise failures separately.
- The [raw data](settlement-latency.json) includes bundle hashes, per-run and per-window measurements, Redis latency history, statement statistics and the separate diagnostics. Diagnostic interval arrays contain count, mean, P99 and maximum. The follow-up also records batch sizes in items. Its timings begin after the first four instrumentation ticks. The diagnostic and pilot bundles were temporary builds with timing probes. Only uninstrumented builds contributed to the throughput comparison.

## Reproducing the workload

Install Bun, PostgreSQL 17 with LZ4 and `pg_stat_statements`, and Redis 7 or 8. Save the original Gateway ESM before changing the writer. Both historical builds came from uncommitted working trees. The hashes identify the samples. With only the current checkout, omit the baseline path to run a single build.

```sh
work=$(mktemp -d)
bun --no-env-file build apps/gateway/src/main.ts --target bun --outfile "$work/baseline.js"
```

After updating the Gateway source, run in the same shell on an otherwise idle machine.

```sh
bun --no-env-file build apps/gateway/src/main.ts --target bun --outfile "$work/compact.js"
run_settlement_comparison() {
  bun --no-env-file scripts/bench-settlement.ts --warmup=4000 --rounds=2 "$@" "$work/baseline.js" "$work/compact.js"
}
run_settlement_comparison --mode=json --concurrency=256 --duration=40000
run_settlement_comparison --mode=mixed --concurrency=256 --stream-clients=128 --duration=40000
run_settlement_comparison --mode=json --concurrency=32 --duration=30000
run_settlement_comparison --mode=mixed --concurrency=256 --stream-clients=64 --duration=30000
```

The runner defaults to three rounds of JSON, SSE and mixed traffic at 128 clients with four seconds of warm-up and 40 seconds of measurement. Mixed mode uses half the clients for streams by default and requires at least one client per type.
