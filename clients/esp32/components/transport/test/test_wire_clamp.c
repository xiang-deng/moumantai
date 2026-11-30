/*
 * test_wire_clamp.c — host-side unit test for the inbound-frame clamp.
 *
 * Links `components/transport/wire_clamp.c`, the nanopb runtime and the
 * generated descriptors; run via `task esp32:test-host`. Frames are built
 * byte-by-byte because nanopb cannot ENCODE the oversize values under test —
 * its structs have nowhere to hold them.
 */

#include "wire_clamp.h"

#include <pb_decode.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "google/protobuf/struct.pb.h"
#include "moumantai/v1/apps.pb.h"
#include "moumantai/v1/chat.pb.h"
#include "moumantai/v1/components.pb.h"
#include "moumantai/v1/envelope.pb.h"
#include "moumantai/v1/projection.pb.h"

static int failed = 0;

#define EXPECT(cond, msg)                                                                                              \
    do {                                                                                                               \
        if (!(cond)) {                                                                                                 \
            fprintf(stderr, "FAIL (%s:%d): %s\n", __FILE__, __LINE__, msg);                                            \
            failed++;                                                                                                  \
        }                                                                                                              \
    } while (0)

/* ---- tiny protobuf writer ------------------------------------------------ */

typedef struct {
    uint8_t b[16384];
    size_t n;
} buf_t;

static void put_varint(buf_t *m, uint64_t v) {
    while (v >= 0x80) {
        m->b[m->n++] = (uint8_t)(v | 0x80);
        v >>= 7;
    }
    m->b[m->n++] = (uint8_t)v;
}

static void put_uint(buf_t *m, uint32_t tag, uint64_t v) {
    put_varint(m, (uint64_t)tag << 3 | PB_WT_VARINT);
    put_varint(m, v);
}

static void put_bytes(buf_t *m, uint32_t tag, const void *data, size_t len) {
    put_varint(m, (uint64_t)tag << 3 | PB_WT_STRING);
    put_varint(m, len);
    memcpy(m->b + m->n, data, len);
    m->n += len;
}

static void put_str(buf_t *m, uint32_t tag, const char *s) {
    put_bytes(m, tag, s, strlen(s));
}

static void put_sub(buf_t *m, uint32_t tag, const buf_t *sub) {
    put_bytes(m, tag, sub->b, sub->n);
}

static char *repeat(const char *unit, size_t times) {
    size_t u = strlen(unit);
    char *s = malloc(u * times + 1);
    for (size_t i = 0; i < times; i++)
        memcpy(s + i * u, unit, u);
    s[u * times] = '\0';
    return s;
}

static void chat_entry(buf_t *e, const char *id, const char *text, const char *client_msg_id) {
    e->n = 0;
    put_str(e, moumantai_v1_ChatWindowEntry_id_tag, id);
    put_uint(e, moumantai_v1_ChatWindowEntry_role_tag, moumantai_v1_ChatRole_CHAT_ROLE_ASSISTANT);
    put_str(e, moumantai_v1_ChatWindowEntry_text_tag, text);
    if (client_msg_id)
        put_str(e, moumantai_v1_ChatWindowEntry_client_msg_id_tag, client_msg_id);
}

/* ---- decode plumbing (the shape proto_decode.c uses) --------------------- */

typedef struct {
    moumantai_v1_ChatWindowEntry entries[4];
    int count;
} entries_t;

static bool entries_cb(pb_istream_t *stream, const pb_field_t *field, void **arg) {
    (void)field;
    entries_t *out = *arg;
    if (out->count >= 4)
        return false;
    moumantai_v1_ChatWindowEntry *e = &out->entries[out->count];
    *e = (moumantai_v1_ChatWindowEntry)moumantai_v1_ChatWindowEntry_init_zero;
    if (!pb_decode(stream, moumantai_v1_ChatWindowEntry_fields, e))
        return false;
    out->count++;
    return true;
}

static bool snapshot_chat_cb(pb_istream_t *stream, const pb_field_t *field, void **arg) {
    (void)stream;
    moumantai_v1_ChatSnapshot *chat = field->pData;
    chat->entries.funcs.decode = entries_cb;
    chat->entries.arg = *arg;
    return true;
}

/* Decode a ServerMessage carrying a chat projection_snapshot into `out`. */
static bool decode_chat_snapshot(const uint8_t *bytes, size_t len, entries_t *out) {
    pb_istream_t outer = pb_istream_from_buffer(bytes, len);
    pb_wire_type_t wt;
    uint32_t tag;
    bool eof;
    if (!pb_decode_tag(&outer, &wt, &tag, &eof) || tag != moumantai_v1_ServerMessage_projection_snapshot_tag)
        return false;
    pb_istream_t inner;
    if (!pb_make_string_substream(&outer, &inner))
        return false;
    moumantai_v1_ProjectionSnapshot s = moumantai_v1_ProjectionSnapshot_init_zero;
    s.cb_payload.funcs.decode = snapshot_chat_cb;
    s.cb_payload.arg = out;
    return pb_decode(&inner, moumantai_v1_ProjectionSnapshot_fields, &s);
}

/* ---- tests --------------------------------------------------------------- */

/* The failure this module exists for, end to end: one 2 KB assistant reply in
 * a chat snapshot used to fail the whole frame, so the panel showed none of
 * the window. */
static void test_long_chat_text_decodes_truncated(void) {
    char *text = repeat("a", 2048);
    buf_t e1, e2, chat, resource, snap, msg;
    chat_entry(&e1, "row-1", text, "esp-1");
    chat_entry(&e2, "row-2", "short", NULL);
    chat.n = 0;
    put_sub(&chat, moumantai_v1_ChatSnapshot_entries_tag, &e1);
    put_sub(&chat, moumantai_v1_ChatSnapshot_entries_tag, &e2);
    resource.n = 0;
    put_uint(&resource, moumantai_v1_ResourceId_kind_tag,
             moumantai_v1_ProjectionResourceKind_PROJECTION_RESOURCE_KIND_CHAT);
    put_str(&resource, moumantai_v1_ResourceId_scope_tag, "home");
    snap.n = 0;
    put_sub(&snap, moumantai_v1_ProjectionSnapshot_resource_tag, &resource);
    put_sub(&snap, moumantai_v1_ProjectionSnapshot_chat_tag, &chat);
    msg.n = 0;
    put_sub(&msg, moumantai_v1_ServerMessage_projection_snapshot_tag, &snap);

    entries_t raw = {0};
    EXPECT(!decode_chat_snapshot(msg.b, msg.n, &raw), "precondition: nanopb fails the whole frame unclamped");

    size_t len = msg.n;
    const uint8_t *out = wire_clamp(msg.b, &len, moumantai_v1_ServerMessage_fields);
    EXPECT(out != NULL && out != msg.b, "clamped into a copy");
    EXPECT(len < msg.n, "shorter");
    entries_t got = {0};
    EXPECT(out && decode_chat_snapshot(out, len, &got), "clamped frame decodes");
    EXPECT(got.count == 2, "both entries survive");
    EXPECT(strlen(got.entries[0].text) == sizeof(got.entries[0].text) - 1, "text cut to the buffer");
    EXPECT(strncmp(got.entries[0].text, text, 64) == 0, "cut keeps the head");
    EXPECT(strcmp(got.entries[0].id, "row-1") == 0, "fields before the long one intact");
    EXPECT(got.entries[0].has_client_msg_id && strcmp(got.entries[0].client_msg_id, "esp-1") == 0,
           "fields after the long one intact");
    EXPECT(strcmp(got.entries[1].text, "short") == 0, "the next entry intact");
    if (out != msg.b)
        free((void *)out);
    free(text);
}

static void test_cut_never_splits_utf8(void) {
    char *text = repeat("\xc3\xa9", 600); /* é, 1200 bytes */
    buf_t e;
    chat_entry(&e, "row-1", text, NULL);
    size_t len = e.n;
    const uint8_t *out = wire_clamp(e.b, &len, moumantai_v1_ChatWindowEntry_fields);
    moumantai_v1_ChatWindowEntry got = moumantai_v1_ChatWindowEntry_init_zero;
    pb_istream_t s = pb_istream_from_buffer(out, len);
    EXPECT(out && pb_decode(&s, moumantai_v1_ChatWindowEntry_fields, &got), "decodes");
    size_t n = strlen(got.text);
    EXPECT(n == 1022, "1023 would split the 512th character; cut at 1022");
    EXPECT(((unsigned char)got.text[n - 1] & 0xC0) == 0x80, "ends on a complete character");
    if (out != e.b)
        free((void *)out);
    free(text);
}

/* A face string lives in a oneof inside a map entry inside a Struct — the
 * path nothing per-field could reach. */
static void test_long_face_string_in_struct_oneof(void) {
    char *text = repeat("x", 700);
    buf_t value, entry, data, msg;
    value.n = 0;
    put_str(&value, google_protobuf_Value_string_value_tag, text);
    entry.n = 0;
    put_str(&entry, google_protobuf_Struct_FieldsEntry_key_tag, "note");
    put_sub(&entry, google_protobuf_Struct_FieldsEntry_value_tag, &value);
    data.n = 0;
    put_sub(&data, google_protobuf_Struct_fields_tag, &entry);
    msg.n = 0;
    put_str(&msg, moumantai_v1_FaceUpdateMsg_app_id_tag, "notes");
    put_sub(&msg, moumantai_v1_FaceUpdateMsg_data_tag, &data);

    size_t len = msg.n;
    const uint8_t *out = wire_clamp(msg.b, &len, moumantai_v1_FaceUpdateMsg_fields);
    EXPECT(out && out != msg.b, "clamped");

    /* Walk to the Value by hand: FaceUpdateMsg.data → Struct.fields[0]. */
    moumantai_v1_FaceUpdateMsg face = moumantai_v1_FaceUpdateMsg_init_zero;
    pb_istream_t s = pb_istream_from_buffer(out, len);
    EXPECT(pb_decode(&s, moumantai_v1_FaceUpdateMsg_fields, &face), "face decodes");
    EXPECT(strcmp(face.app_id, "notes") == 0, "app id intact");

    pb_istream_t d = pb_istream_from_buffer(out, len);
    pb_wire_type_t wt;
    uint32_t tag;
    bool eof;
    size_t got_len = 0;
    while (pb_decode_tag(&d, &wt, &tag, &eof)) {
        if (tag != moumantai_v1_FaceUpdateMsg_data_tag) {
            pb_skip_field(&d, wt);
            continue;
        }
        pb_istream_t st, en;
        pb_make_string_substream(&d, &st); /* Struct */
        pb_decode_tag(&st, &wt, &tag, &eof);
        pb_make_string_substream(&st, &en); /* FieldsEntry */
        google_protobuf_Struct_FieldsEntry fe = google_protobuf_Struct_FieldsEntry_init_zero;
        EXPECT(pb_decode(&en, google_protobuf_Struct_FieldsEntry_fields, &fe), "entry decodes");
        EXPECT(fe.value.which_kind == google_protobuf_Value_string_value_tag, "still a string");
        got_len = strlen(fe.value.kind.string_value);
        break;
    }
    EXPECT(got_len == sizeof(((google_protobuf_Value *)0)->kind.string_value) - 1, "string cut to the buffer");
    if (out != msg.b)
        free((void *)out);
    free(text);
}

/* The other whole-frame failure: one element past a static max_count. */
static void test_array_past_capacity_is_cut(void) {
    buf_t column, def;
    column.n = 0;
    char id[16];
    for (int i = 0; i < 40; i++) {
        snprintf(id, sizeof(id), "c%d", i);
        put_str(&column, moumantai_v1_ColumnComponent_children_tag, id);
    }
    def.n = 0;
    put_str(&def, moumantai_v1_ComponentDef_id_tag, "col");
    put_sub(&def, moumantai_v1_ComponentDef_column_tag, &column);

    moumantai_v1_ComponentDef raw = moumantai_v1_ComponentDef_init_zero;
    pb_istream_t r = pb_istream_from_buffer(def.b, def.n);
    EXPECT(!pb_decode(&r, moumantai_v1_ComponentDef_fields, &raw), "precondition: array overflow fails the decode");

    size_t len = def.n;
    const uint8_t *out = wire_clamp(def.b, &len, moumantai_v1_ComponentDef_fields);
    moumantai_v1_ComponentDef got = moumantai_v1_ComponentDef_init_zero;
    pb_istream_t s = pb_istream_from_buffer(out, len);
    EXPECT(out && pb_decode(&s, moumantai_v1_ComponentDef_fields, &got), "clamped decodes");
    size_t cap = sizeof(got.component.column.children) / sizeof(got.component.column.children[0]);
    EXPECT(got.component.column.children_count == cap, "cut to capacity");
    EXPECT(strcmp(got.component.column.children[cap - 1], "c31") == 0, "the first ones kept, in order");
    if (out != def.b)
        free((void *)out);
}

static void test_frame_that_fits_is_returned_as_is(void) {
    buf_t e;
    chat_entry(&e, "row-1", "hello", "esp-1");
    size_t len = e.n;
    const uint8_t *out = wire_clamp(e.b, &len, moumantai_v1_ChatWindowEntry_fields);
    EXPECT(out == e.b, "no copy");
    EXPECT(len == e.n, "length unchanged");
}

static void test_malformed_frame_is_refused(void) {
    buf_t e;
    chat_entry(&e, "row-1", "hello", NULL);
    size_t len = e.n - 2; /* cut inside the text */
    EXPECT(wire_clamp(e.b, &len, moumantai_v1_ChatWindowEntry_fields) == NULL, "NULL on truncated bytes");
}

int main(void) {
    test_long_chat_text_decodes_truncated();
    test_cut_never_splits_utf8();
    test_long_face_string_in_struct_oneof();
    test_array_past_capacity_is_cut();
    test_frame_that_fits_is_returned_as_is();
    test_malformed_frame_is_refused();
    if (failed) {
        fprintf(stderr, "%d assertion(s) failed\n", failed);
        return 1;
    }
    printf("wire_clamp: all assertions passed\n");
    return 0;
}
