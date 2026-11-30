/*
 * test_reassembly_cap.c — host-side test for the R5b multi-fragment
 * reassembly size cap.
 *
 * The reassembly state machine is entangled with the WS event struct, but the
 * cap decision is one pure predicate, and `transport.c` calls exactly this one
 * at both fragment paths. Run via `task esp32:test-host`.
 *
 * This test used to carry its own `64 * 1024` — production had already moved
 * to 128 KB, so every assertion here was about a limit that no longer existed.
 * Including `transport_tuning.h` fixed that drift, but introduced a subtler
 * problem: every boundary assertion then referenced
 * `MOUMANTAI_REASSEMBLY_MAX_BYTES`, so the assertions MOVED WITH the constant.
 * Changing the shipped cap from 128 KB to 64 KB — a plausible regression, e.g.
 * reverting a config bump — left this file fully green, because the arithmetic
 * stayed self-consistent with whatever the constant happened to be.
 *
 * `test_shipped_cap_value` below therefore pins the real number with literals,
 * from both sides. It is the only place in this file that may do so, and it is
 * deliberate: the symbolic assertions prove the predicate's arithmetic, this
 * one proves WHICH cap the firmware ships. Raising the cap is a deliberate
 * change and should update this test; drifting into a different cap should
 * not be silent. The other three ESP32 host suites pin literals the same way.
 */

#include "transport_tuning.h"

#include <stdio.h>

static int failed = 0;
#define EXPECT(cond, msg)                                                                                              \
    do {                                                                                                               \
        if (!(cond)) {                                                                                                 \
            fprintf(stderr, "FAIL: %s (line %d)\n", msg, __LINE__);                                                    \
            failed++;                                                                                                  \
        }                                                                                                              \
    } while (0)

/* First fragment: nothing buffered yet, sizing off the announced payload_len. */
static void test_first_fragment_cap(void) {
    EXPECT(!reassembly_exceeds_cap(0, 0), "0 bytes ok");
    EXPECT(!reassembly_exceeds_cap(0, 1024), "1 KB ok");
    EXPECT(!reassembly_exceeds_cap(0, 64 * 1024), "64 KB ok");
    EXPECT(!reassembly_exceeds_cap(0, MOUMANTAI_REASSEMBLY_MAX_BYTES), "exactly cap ok");
    EXPECT(reassembly_exceeds_cap(0, MOUMANTAI_REASSEMBLY_MAX_BYTES + 1), "just over cap aborts");
    EXPECT(reassembly_exceeds_cap(0, 2 * MOUMANTAI_REASSEMBLY_MAX_BYTES), "2x cap aborts");
}

/* Continuation fragment: what is buffered plus what this chunk adds. */
static void test_accumulate_cap(void) {
    EXPECT(!reassembly_exceeds_cap(0, 0), "empty no chunk");
    EXPECT(!reassembly_exceeds_cap(32 * 1024, 16 * 1024), "48 KB accumulated ok");
    EXPECT(!reassembly_exceeds_cap(MOUMANTAI_REASSEMBLY_MAX_BYTES - 1024, 1024), "exactly at cap ok");
    EXPECT(reassembly_exceeds_cap(MOUMANTAI_REASSEMBLY_MAX_BYTES - 1024, 1025), "just past cap aborts");
    EXPECT(reassembly_exceeds_cap(MOUMANTAI_REASSEMBLY_MAX_BYTES, 1), "cap + 1 aborts");
    EXPECT(reassembly_exceeds_cap(10, MOUMANTAI_REASSEMBLY_MAX_BYTES), "huge chunk on tiny buffer aborts");
}

/*
 * The shipped cap is 128 KB. Pinned from both sides with literals so the
 * value cannot drift: a symbolic assertion would simply follow it.
 */
static void test_shipped_cap_value(void) {
    EXPECT(!reassembly_exceeds_cap(0, 128 * 1024), "128 KB is accepted — the shipped cap");
    EXPECT(reassembly_exceeds_cap(0, 128 * 1024 + 1), "one byte past 128 KB aborts");
    EXPECT(!reassembly_exceeds_cap(127 * 1024, 1024), "127 KB + 1 KB still fits");
    EXPECT(reassembly_exceeds_cap(127 * 1024, 1025), "127 KB + 1 KB + 1 aborts");
}

int main(void) {
    printf("test_shipped_cap_value...   ");
    test_shipped_cap_value();
    printf("done\n");
    printf("test_first_fragment_cap...  ");
    test_first_fragment_cap();
    printf("done\n");
    printf("test_accumulate_cap...      ");
    test_accumulate_cap();
    printf("done\n");

    if (failed) {
        printf("\n%d assertion(s) FAILED\n", failed);
        return 1;
    }
    printf("\nAll tests passed.\n");
    return 0;
}
