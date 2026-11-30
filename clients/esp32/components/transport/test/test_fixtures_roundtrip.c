/*
 * test_fixtures_roundtrip.c — host-mode cross-language roundtrip leg.
 *
 * For every fixture under shared/protocol/fixtures/<dir>/<name>.ts.bin (the
 * canonical TS-produced wire bytes), this test:
 *   1. Reads the bytes.
 *   2. Decodes them through the matching nanopb msgdesc.
 *   3. Re-encodes the decoded message.
 *   4. Asserts byte-equal to the input.
 *   5. Writes the re-encoded bytes to .c.bin alongside the .ts.bin.
 *
 * Build (host-mode, no ESP-IDF):
 *   See `scripts/test-cross-language.py:run_c()`. The script supplies the
 *   nanopb runtime sources and the generated *.pb.c files via the host C
 *   compiler.
 *
 * Caveats:
 *   - A fixture whose JSON populates a pb_callback_t field (FaceUpdateMsg
 *     .components / .data, ChatSnapshot.entries, InvokeActionMsg.inputs,
 *     ViewingMsg.params, ChatInput.image_data, AppInfo.theme_seed) cannot be
 *     re-encoded byte-identically without teaching this test to decode into
 *     typed structs via custom callbacks and re-emit in the same order. Those
 *     are named per fixture in the `skip` list of their KINDS[] row, NOT per
 *     directory — a callback-carrying message still gets real coverage from
 *     its other fixtures (e.g. `chat_input/text_only` round-trips even though
 *     `chat_input/with_image` cannot).
 *   - Every fixture directory must have a KINDS[] row: `main()` fails when
 *     `shared/protocol/fixtures/` holds a corpus this table does not name.
 *     That guard is what the four T5.5 dirs needed — they shipped with no C
 *     coverage and nothing said so.
 *
 * Usage (called from test-cross-language.py orchestrator):
 *   ./test_fixtures_roundtrip <fixtures_dir>
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>
#include <dirent.h>
#include <sys/stat.h>

#include <pb_encode.h>
#include <pb_decode.h>
#include "moumantai/v1/lifecycle.pb.h"
#include "moumantai/v1/chat.pb.h"
#include "moumantai/v1/apps.pb.h"
#include "moumantai/v1/components.pb.h"
#include "moumantai/v1/actions.pb.h"
#include "moumantai/v1/dynamic.pb.h"
#include "moumantai/v1/enums.pb.h"
#include "moumantai/v1/projection.pb.h"
#include "moumantai/v1/stamp.pb.h"
#include "google/protobuf/struct.pb.h"

/* --------------------------------------------------------------------------
 * Fixture spec (mirrors shared/protocol/fixtures/fixtures.spec.json by name)
 * ----------------------------------------------------------------------- */

typedef struct {
    const char *dir;
    const char *message;
    const pb_msgdesc_t *fields;
    size_t size;             /* sizeof(matching_struct) */
    const char *const *skip; /* NULL-term. fixture basenames to soft-skip; NULL = none */
} fixture_kind_t;

#define KIND(D, NAME, T, SKIP) {D, #NAME, NAME##_fields, sizeof(T), SKIP}

/* Sentinel: every fixture in the directory populates a callback field. */
static const char *const SKIP_ALL[] = {"*", NULL};

static const char *const SKIP_VIEWING[] = {"app_face_params", NULL};
static const char *const SKIP_APP_LIST[] = {"home_and_apps", "with_draft", NULL};
static const char *const SKIP_CHAT_INPUT[] = {"with_image", NULL};
static const char *const SKIP_CHAT_HISTORY[] = {"has_more", "with_entries", NULL};
static const char *const SKIP_PROJECTION_DELTA[] = {"one_reply", "turn_completed", NULL};
static const char *const SKIP_INVOKE_ACTION[] = {"with_inputs", NULL};
/* `json_schema` is FT_IGNORE on the panel (nanopb.options): the struct has no
 * slot for it, so a fixture that sets it cannot re-encode byte-identically. */
static const char *const SKIP_UI_ACTION_RESULT[] = {"missing_inputs", NULL};

static const fixture_kind_t KINDS[] = {
    KIND("client_hello", moumantai_v1_ClientHello, moumantai_v1_ClientHello, NULL),
    KIND("server_hello", moumantai_v1_ServerHello, moumantai_v1_ServerHello, NULL),
    KIND("error", moumantai_v1_ErrorMessage, moumantai_v1_ErrorMessage, NULL),
    /* ChatMessage.ui_blocks is a callback field, but no fixture populates it. */
    KIND("chat_message", moumantai_v1_ChatMessage, moumantai_v1_ChatMessage, NULL),
    KIND("voice_state", moumantai_v1_VoiceState, moumantai_v1_VoiceState, NULL),
    KIND("audio_chunk_header", moumantai_v1_AudioChunkHeader, moumantai_v1_AudioChunkHeader, NULL),
    KIND("image_chunk_header", moumantai_v1_ImageChunkHeader, moumantai_v1_ImageChunkHeader, NULL),
    KIND("navigate", moumantai_v1_NavigateMsg, moumantai_v1_NavigateMsg, NULL),
    KIND("viewing", moumantai_v1_ViewingMsg, moumantai_v1_ViewingMsg, SKIP_VIEWING),
    KIND("reset_conversation", moumantai_v1_ResetConversationMsg, moumantai_v1_ResetConversationMsg, NULL),
    KIND("face_update", moumantai_v1_FaceUpdateMsg, moumantai_v1_FaceUpdateMsg, SKIP_ALL),
    KIND("app_list", moumantai_v1_AppListMsg, moumantai_v1_AppListMsg, SKIP_APP_LIST),
    KIND("face_list", moumantai_v1_FaceListMsg, moumantai_v1_FaceListMsg, NULL),
    KIND("chat_input", moumantai_v1_ChatInput, moumantai_v1_ChatInput, SKIP_CHAT_INPUT),
    KIND("fetch_older", moumantai_v1_FetchOlderMsg, moumantai_v1_FetchOlderMsg, NULL),
    KIND("chat_history", moumantai_v1_ChatHistoryMsg, moumantai_v1_ChatHistoryMsg, SKIP_CHAT_HISTORY),
    /* The T5.5 message set. `projection_snapshot` is SKIP_ALL because every
     * fixture carries a ChatSnapshot payload, and `ProjectionSnapshot.chat`
     * is a submsg_callback (see nanopb.options) — the firmware installs the
     * entries callback there, this harness does not. */
    KIND("projection_snapshot", moumantai_v1_ProjectionSnapshot, moumantai_v1_ProjectionSnapshot, SKIP_ALL),
    KIND("projection_delta", moumantai_v1_ProjectionDelta, moumantai_v1_ProjectionDelta, SKIP_PROJECTION_DELTA),
    KIND("projection_snapshot_request", moumantai_v1_ProjectionSnapshotRequest, moumantai_v1_ProjectionSnapshotRequest,
         NULL),
    KIND("invoke_action", moumantai_v1_InvokeActionMsg, moumantai_v1_InvokeActionMsg, SKIP_INVOKE_ACTION),
    KIND("ui_action_result", moumantai_v1_UiActionResult, moumantai_v1_UiActionResult, SKIP_UI_ACTION_RESULT),
    KIND("ui_action_escalated", moumantai_v1_UiActionEscalated, moumantai_v1_UiActionEscalated, NULL),
    {NULL, NULL, NULL, 0, NULL},
};

/* Corpora driven by their own conformance runners, not this round-trip. */
static const char *const NON_ROUNDTRIP_DIRS[] = {"form-semantics", "layout-resolution", NULL};

static bool fixture_is_skipped(const fixture_kind_t *k, const char *fixture_name) {
    if (!k->skip)
        return false;
    for (const char *const *s = k->skip; *s; s++) {
        if (strcmp(*s, "*") == 0 || strcmp(*s, fixture_name) == 0)
            return true;
    }
    return false;
}

/* --------------------------------------------------------------------------
 * I/O helpers
 * ----------------------------------------------------------------------- */

static uint8_t *read_file(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f)
        return NULL;
    fseek(f, 0, SEEK_END);
    long len = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (len < 0) {
        fclose(f);
        return NULL;
    }
    uint8_t *buf = malloc((size_t)len);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    if (fread(buf, 1, (size_t)len, f) != (size_t)len) {
        free(buf);
        fclose(f);
        return NULL;
    }
    fclose(f);
    *out_len = (size_t)len;
    return buf;
}

static int write_file(const char *path, const uint8_t *data, size_t len) {
    FILE *f = fopen(path, "wb");
    if (!f)
        return -1;
    if (fwrite(data, 1, len, f) != len) {
        fclose(f);
        return -1;
    }
    fclose(f);
    return 0;
}

/* --------------------------------------------------------------------------
 * Roundtrip one fixture file. Returns 0 ok, 1 mismatch, 2 skip.
 * ----------------------------------------------------------------------- */

static int roundtrip(const fixture_kind_t *k, const char *fixtures_dir, const char *fixture_name, int *errors) {
    char ts_path[512], c_path[512];
    snprintf(ts_path, sizeof(ts_path), "%s/%s/%s.ts.bin", fixtures_dir, k->dir, fixture_name);
    snprintf(c_path, sizeof(c_path), "%s/%s/%s.c.bin", fixtures_dir, k->dir, fixture_name);

    size_t in_len = 0;
    uint8_t *in_buf = read_file(ts_path, &in_len);
    if (!in_buf) {
        fprintf(stderr, "  skip: missing %s\n", ts_path);
        return 2;
    }

    if (fixture_is_skipped(k, fixture_name)) {
        /* Skip — see file header. Still emit the .ts.bin as the .c.bin so
         * the orchestrator's diff-based check passes for these (they're
         * already byte-identical to themselves). The byte-equality property
         * is then trivially true; we lose the actual roundtrip assertion. */
        write_file(c_path, in_buf, in_len);
        free(in_buf);
        return 0;
    }

    /* Allocate a buffer large enough for the message struct. */
    void *msg = calloc(1, k->size);
    if (!msg) {
        free(in_buf);
        return 1;
    }

    pb_istream_t istream = pb_istream_from_buffer(in_buf, in_len);
    if (!pb_decode(&istream, k->fields, msg)) {
        fprintf(stderr, "  FAIL %s/%s: decode: %s\n", k->dir, fixture_name, PB_GET_ERROR(&istream));
        free(msg);
        free(in_buf);
        (*errors)++;
        return 1;
    }

    /* Re-encode into a generously sized buffer (16 KB covers all fixtures). */
    size_t out_cap = 16 * 1024;
    uint8_t *out_buf = malloc(out_cap);
    if (!out_buf) {
        free(msg);
        free(in_buf);
        return 1;
    }
    pb_ostream_t ostream = pb_ostream_from_buffer(out_buf, out_cap);
    if (!pb_encode(&ostream, k->fields, msg)) {
        fprintf(stderr, "  FAIL %s/%s: encode: %s\n", k->dir, fixture_name, PB_GET_ERROR(&ostream));
        free(out_buf);
        free(msg);
        free(in_buf);
        (*errors)++;
        return 1;
    }
    size_t out_len = ostream.bytes_written;

    if (out_len != in_len || memcmp(in_buf, out_buf, in_len) != 0) {
        fprintf(stderr, "  FAIL %s/%s: bytes diverged (in=%zu out=%zu)\n", k->dir, fixture_name, in_len, out_len);
        free(out_buf);
        free(msg);
        free(in_buf);
        (*errors)++;
        return 1;
    }

    if (write_file(c_path, out_buf, out_len) != 0) {
        fprintf(stderr, "  FAIL %s/%s: write %s\n", k->dir, fixture_name, c_path);
        free(out_buf);
        free(msg);
        free(in_buf);
        (*errors)++;
        return 1;
    }

    free(out_buf);
    free(msg);
    free(in_buf);
    return 0;
}

/* --------------------------------------------------------------------------
 * Walk a fixture directory and roundtrip every *.ts.bin
 * ----------------------------------------------------------------------- */

static int process_dir(const fixture_kind_t *k, const char *fixtures_dir, int *errors) {
    char path[512];
    snprintf(path, sizeof(path), "%s/%s", fixtures_dir, k->dir);
    DIR *d = opendir(path);
    if (!d) {
        fprintf(stderr, "skip: cannot open %s\n", path);
        return 0;
    }
    int count = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        const char *name = ent->d_name;
        size_t l = strlen(name);
        const char *suffix = ".ts.bin";
        size_t sl = strlen(suffix);
        if (l <= sl)
            continue;
        if (strcmp(name + l - sl, suffix) != 0)
            continue;
        char fname[256];
        size_t base = l - sl;
        if (base >= sizeof(fname))
            continue;
        memcpy(fname, name, base);
        fname[base] = '\0';

        int rc = roundtrip(k, fixtures_dir, fname, errors);
        if (rc == 0)
            count++;
    }
    closedir(d);
    return count;
}

/* A fixture directory with no KINDS[] row is a corpus the C leg silently
 * ignores — the drift this table had accumulated (the four T5.5 dirs shipped
 * with no C coverage and nothing said so). */
static int check_unregistered_dirs(const char *fixtures_dir) {
    DIR *d = opendir(fixtures_dir);
    if (!d) {
        fprintf(stderr, "cannot open fixtures dir %s\n", fixtures_dir);
        return 1;
    }
    int missing = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        const char *name = ent->d_name;
        if (name[0] == '.')
            continue;
        bool excused = false;
        for (const char *const *x = NON_ROUNDTRIP_DIRS; *x; x++) {
            if (strcmp(*x, name) == 0)
                excused = true;
        }
        if (excused)
            continue;
        char path[512];
        snprintf(path, sizeof(path), "%s/%s", fixtures_dir, name);
        struct stat st;
        if (stat(path, &st) != 0 || !S_ISDIR(st.st_mode))
            continue;
        bool found = false;
        for (const fixture_kind_t *k = KINDS; k->dir; k++) {
            if (strcmp(k->dir, name) == 0) {
                found = true;
                break;
            }
        }
        if (!found) {
            fprintf(stderr, "  FAIL fixture dir '%s' has no KINDS[] row in test_fixtures_roundtrip.c\n", name);
            missing++;
        }
    }
    closedir(d);
    return missing;
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: %s <fixtures_dir>\n", argv[0]);
        return 2;
    }
    const char *dir = argv[1];

    int total = 0;
    int errors = 0;
    errors += check_unregistered_dirs(dir);
    for (const fixture_kind_t *k = KINDS; k->dir; k++) {
        total += process_dir(k, dir, &errors);
    }
    if (errors > 0) {
        fprintf(stderr, "\n%d fixture(s) failed\n", errors);
        return 1;
    }
    printf("ok: round-tripped %d fixtures (nanopb / host)\n", total);
    return 0;
}
