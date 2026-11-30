/*
 * test_chat_ring.c — host-side unit test for the panel's chat log.
 *
 * Links `components/chat/chat_ring.c` itself; run via `task esp32:test-host`.
 */

#include "chat_ring.h"

#include <stdio.h>
#include <string.h>

static int failed = 0;

#define EXPECT(cond, msg)                                                                                              \
    do {                                                                                                               \
        if (!(cond)) {                                                                                                 \
            fprintf(stderr, "FAIL (%s:%d): %s\n", __FILE__, __LINE__, msg);                                            \
            failed++;                                                                                                  \
        }                                                                                                              \
    } while (0)

static moumantai_v1_ChatWindowEntry entry(const char *id, moumantai_v1_ChatRole role, const char *text,
                                          const char *client_msg_id) {
    moumantai_v1_ChatWindowEntry e = moumantai_v1_ChatWindowEntry_init_zero;
    strncpy(e.id, id, sizeof(e.id) - 1);
    e.role = role;
    strncpy(e.text, text, sizeof(e.text) - 1);
    if (client_msg_id) {
        e.has_client_msg_id = true;
        strncpy(e.client_msg_id, client_msg_id, sizeof(e.client_msg_id) - 1);
    }
    return e;
}

#define USER moumantai_v1_ChatRole_CHAT_ROLE_USER
#define ASSISTANT moumantai_v1_ChatRole_CHAT_ROLE_ASSISTANT

/* The bug this module exists for: the host persists the send's client_msg_id
 * on the user row it writes, and the optimistic row stored with an empty id
 * was matched by id only — so it never matched, survived every window, and
 * sat duplicated below the reply. */
static void test_window_row_retires_its_optimistic_row(void) {
    chat_ring_clear();
    chat_ring_add_local("home", "hi", "esp-1");
    EXPECT(chat_ring_count() == 1, "optimistic row stored");

    moumantai_v1_ChatWindowEntry w[] = {
        entry("row-1", USER, "hi", "esp-1"),
        entry("row-2", ASSISTANT, "hello!", NULL),
    };
    EXPECT(chat_ring_apply_window("home", w, 2), "apply");
    EXPECT(chat_ring_count() == 2, "no duplicate: the committed row replaced the optimistic one");
    EXPECT(strcmp(chat_ring_at(0)->id, "row-1") == 0, "user row first");
    EXPECT(strcmp(chat_ring_at(chat_ring_count() - 1)->text, "hello!") == 0, "reply last — nothing pinned below it");
    EXPECT(chat_ring_at(0)->client_msg_id == NULL, "the surviving row is the server's, not optimistic");
}

/* A window that lands between the send and the host committing it (the reply
 * to an earlier turn, a second device's message) must not drop the send. */
static void test_uncommitted_optimistic_row_survives_at_scope_tail(void) {
    chat_ring_clear();
    chat_ring_add_local("home", "second", "esp-2");
    moumantai_v1_ChatWindowEntry w[] = {entry("row-1", USER, "first", "esp-1")};
    EXPECT(chat_ring_apply_window("home", w, 1), "apply");
    EXPECT(chat_ring_count() == 2, "window row + pending send");
    EXPECT(strcmp(chat_ring_at(0)->id, "row-1") == 0, "server row first");
    EXPECT(chat_ring_at(1)->client_msg_id && strcmp(chat_ring_at(1)->client_msg_id, "esp-2") == 0,
           "pending send stays, after the window");
}

static void test_window_replaces_only_its_own_scope(void) {
    chat_ring_clear();
    moumantai_v1_ChatWindowEntry a[] = {entry("a-1", USER, "in app", NULL)};
    moumantai_v1_ChatWindowEntry h1[] = {entry("h-1", USER, "old", NULL), entry("h-2", ASSISTANT, "old reply", NULL)};
    moumantai_v1_ChatWindowEntry h2[] = {entry("h-3", USER, "new", NULL)};
    chat_ring_apply_window("app:foo", a, 1);
    chat_ring_apply_window("home", h1, 2);
    chat_ring_apply_window("home", h2, 1);
    EXPECT(chat_ring_count() == 2, "home replaced wholesale; app kept");
    EXPECT(strcmp(chat_ring_at(0)->scope, "app:foo") == 0, "other scope untouched");
    EXPECT(strcmp(chat_ring_at(1)->id, "h-3") == 0, "home is the new window");
}

static void test_refusal_marks_the_row_failed(void) {
    chat_ring_clear();
    chat_ring_add_local("home", "hi", "esp-1");
    EXPECT(!chat_ring_mark_failed("esp-other", "nope"), "unknown id is a no-op");
    EXPECT(chat_ring_at(0)->failure == NULL, "not failed yet");
    EXPECT(chat_ring_mark_failed("esp-1", "too many turns"), "refusal correlates by client_msg_id");
    EXPECT(chat_ring_at(0)->failure && strcmp(chat_ring_at(0)->failure, "too many turns") == 0, "reason kept");

    /* A refused send is never committed, so the next window keeps it. */
    moumantai_v1_ChatWindowEntry w[] = {entry("row-9", ASSISTANT, "unrelated", NULL)};
    chat_ring_apply_window("home", w, 1);
    EXPECT(chat_ring_count() == 2 && chat_ring_at(1)->failure != NULL, "failed row survives a window");
}

static void test_full_log_evicts_oldest(void) {
    chat_ring_clear();
    char id[16];
    for (int i = 0; i < CHAT_RING_CAP + 5; i++) {
        snprintf(id, sizeof(id), "esp-%d", i);
        chat_ring_add_local("home", id, id);
    }
    EXPECT(chat_ring_count() == CHAT_RING_CAP, "capped");
    EXPECT(strcmp(chat_ring_at(0)->text, "esp-5") == 0, "oldest five evicted");
    EXPECT(strcmp(chat_ring_at(CHAT_RING_CAP - 1)->text, "esp-34") == 0, "newest kept");
    EXPECT(chat_ring_at(CHAT_RING_CAP) == NULL, "past the end");
    chat_ring_clear();
    EXPECT(chat_ring_count() == 0, "cleared");
}

int main(void) {
    test_window_row_retires_its_optimistic_row();
    test_uncommitted_optimistic_row_survives_at_scope_tail();
    test_window_replaces_only_its_own_scope();
    test_refusal_marks_the_row_failed();
    test_full_log_evicts_oldest();
    if (failed) {
        fprintf(stderr, "%d assertion(s) failed\n", failed);
        return 1;
    }
    printf("chat_ring: all assertions passed\n");
    return 0;
}
