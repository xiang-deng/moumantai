/*
 * offline_queue.c — see offline_queue.h. Kept free of ESP-IDF so the host
 * test compiles the shipping implementation rather than a transcription of it.
 *
 * Single-writer by construction: every caller runs on the event-loop task.
 */

#include "offline_queue.h"

#include <string.h>

typedef struct {
    char scope[OFFLINE_QUEUE_MAX_SESSION];
    char text[OFFLINE_QUEUE_MAX_TEXT];
    char client_msg_id[OFFLINE_QUEUE_MAX_MSGID];
} offline_chat_entry_t;

static offline_chat_entry_t s_oq[OFFLINE_QUEUE_CAP];
static size_t s_oq_head = 0;
static size_t s_oq_count = 0;

bool offline_queue_enqueue(const char *scope, const char *text, const char *client_msg_id) {
    if (!text || !client_msg_id)
        return false;
    if (strlen(text) >= OFFLINE_QUEUE_MAX_TEXT)
        return false;
    if (strlen(client_msg_id) >= OFFLINE_QUEUE_MAX_MSGID)
        return false;
    if (scope && strlen(scope) >= OFFLINE_QUEUE_MAX_SESSION)
        return false;

    if (s_oq_count == OFFLINE_QUEUE_CAP) {
        s_oq_head = (s_oq_head + 1) % OFFLINE_QUEUE_CAP;
        s_oq_count--;
    }
    size_t slot = (s_oq_head + s_oq_count) % OFFLINE_QUEUE_CAP;
    offline_chat_entry_t *e = &s_oq[slot];
    e->scope[0] = '\0';
    if (scope) {
        strncpy(e->scope, scope, OFFLINE_QUEUE_MAX_SESSION - 1);
        e->scope[OFFLINE_QUEUE_MAX_SESSION - 1] = '\0';
    }
    strncpy(e->text, text, OFFLINE_QUEUE_MAX_TEXT - 1);
    e->text[OFFLINE_QUEUE_MAX_TEXT - 1] = '\0';
    strncpy(e->client_msg_id, client_msg_id, OFFLINE_QUEUE_MAX_MSGID - 1);
    e->client_msg_id[OFFLINE_QUEUE_MAX_MSGID - 1] = '\0';
    s_oq_count++;
    return true;
}

size_t offline_queue_size(void) {
    return s_oq_count;
}

bool offline_queue_peek(size_t idx, const char **out_scope, const char **out_text, const char **out_client_msg_id) {
    if (idx >= s_oq_count)
        return false;
    size_t slot = (s_oq_head + idx) % OFFLINE_QUEUE_CAP;
    if (out_scope)
        *out_scope = s_oq[slot].scope;
    if (out_text)
        *out_text = s_oq[slot].text;
    if (out_client_msg_id)
        *out_client_msg_id = s_oq[slot].client_msg_id;
    return true;
}

bool offline_queue_pop_head(void) {
    if (s_oq_count == 0)
        return false;
    s_oq_head = (s_oq_head + 1) % OFFLINE_QUEUE_CAP;
    s_oq_count--;
    return true;
}

void offline_queue_clear(void) {
    s_oq_head = 0;
    s_oq_count = 0;
}
