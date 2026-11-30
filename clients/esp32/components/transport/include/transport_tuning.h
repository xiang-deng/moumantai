#pragma once

/*
 * transport_tuning.h — reconnect + reassembly tuning, and the two pure
 * decisions derived from it.
 *
 * Freestanding on purpose (<stdbool.h>/<stdint.h> only, no ESP-IDF, no
 * nanopb): the host tests under `test/` compile this header, so the numbers
 * they assert against are the numbers the firmware ships. Both constants and
 * both bodies used to be re-`#define`d and re-typed inside each test under a
 * "keep byte-identical" comment, and the reassembly cap had already drifted —
 * the tests asserted a 64 KB limit against a production 128 KB one.
 */

#include <stdbool.h>
#include <stdint.h>

/* Backoff schedule: 1 s doubling to 30 s, plus up to 50% jitter. */
#define MOUMANTAI_RECONNECT_BASE_MS 1000
#define MOUMANTAI_RECONNECT_MAX_MS 30000
#define MOUMANTAI_RECONNECT_SHIFT_CAP 5

/* Largest message we will reassemble out of WS continuation frames. */
#define MOUMANTAI_REASSEMBLY_MAX_BYTES (128 * 1024)

/**
 * Delay before reconnect attempt `attempt` (0-based). `jitter_rand` is a raw
 * random draw; the result is `delay + [0, delay/2]`, so several panels that
 * dropped together do not retry in lockstep. The `+ 1` on the modulus makes
 * the top of that range reachable.
 */
static inline uint32_t compute_reconnect_delay_ms(int attempt, uint32_t jitter_rand) {
    if (attempt < 0)
        attempt = 0;
    int shift = attempt > MOUMANTAI_RECONNECT_SHIFT_CAP ? MOUMANTAI_RECONNECT_SHIFT_CAP : attempt;
    uint32_t delay_ms = (uint32_t)MOUMANTAI_RECONNECT_BASE_MS << shift;
    if (delay_ms > MOUMANTAI_RECONNECT_MAX_MS)
        delay_ms = MOUMANTAI_RECONNECT_MAX_MS;
    uint32_t jitter = jitter_rand % (delay_ms / 2 + 1);
    return delay_ms + jitter;
}

/**
 * Would holding `have` bytes and taking `adding` more exceed the cap?
 * Both fragment paths ask this: the first fragment with `have == 0` (it is
 * sizing the buffer off `payload_len`), each continuation with what it has.
 */
static inline bool reassembly_exceeds_cap(int have, int adding) {
    return (have + adding) > MOUMANTAI_REASSEMBLY_MAX_BYTES;
}
