#include "wire_clamp.h"

#include <pb_common.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

/* Message nesting the clamp follows. A face's Struct data is the deepest real
 * path (ServerMessage → FaceUpdateMsg → Struct → FieldsEntry → Value → …, ~10
 * levels); past this depth a submessage is copied as-is, which costs an absurd
 * frame nothing but the protection. Each level is ~150 bytes of the 12 KB
 * WebSocket task stack. */
#define CLAMP_MAX_DEPTH 20
/* Fields per message whose element count is tracked. ComponentDef, the widest
 * message the panel decodes, has 27. Counts are uint8_t: every `max_count` in
 * nanopb.options is at most 64. */
#define CLAMP_MAX_FIELDS 48

static bool read_varint(const uint8_t *p, size_t len, size_t *pos, uint64_t *out) {
    uint64_t v = 0;
    for (unsigned shift = 0; shift < 64; shift += 7) {
        if (*pos >= len)
            return false;
        uint8_t b = p[(*pos)++];
        v |= (uint64_t)(b & 0x7F) << shift;
        if (!(b & 0x80)) {
            *out = v;
            return true;
        }
    }
    return false;
}

static size_t varint_len(uint64_t v) {
    size_t n = 1;
    while (v >= 0x80) {
        v >>= 7;
        n++;
    }
    return n;
}

static size_t put_varint(uint8_t *out, uint64_t v) {
    size_t n = 0;
    while (v >= 0x80) {
        out[n++] = (uint8_t)(v | 0x80);
        v >>= 7;
    }
    out[n++] = (uint8_t)v;
    return n;
}

/* Longest prefix of `s[0..n)` that is at most `cap` bytes and does not split a
 * UTF-8 sequence: back off while the first byte cut away is a continuation. */
static size_t utf8_cut(const uint8_t *s, size_t n, size_t cap) {
    if (n <= cap)
        return n;
    size_t k = cap;
    while (k > 0 && (s[k] & 0xC0) == 0x80)
        k--;
    return k;
}

/* Clamp the message body `in[0..len)` of type `desc`, writing the result to
 * `out` when it is non-NULL. `out` has room for `len` bytes: the result is
 * never longer than the input, and every write lands at or before the input
 * offset it came from — including a child's body, written behind a length
 * prefix sized for the ORIGINAL length and slid left once the new one is
 * known. Returns the clamped length, or -1 on malformed bytes. */
static long clamp(const uint8_t *in, size_t len, const pb_msgdesc_t *desc, uint8_t *out, int depth) {
    pb_field_iter_t it;
    bool have_fields = pb_field_iter_begin(&it, desc, NULL);
    uint8_t seen[CLAMP_MAX_FIELDS] = {0};
    size_t pos = 0;
    size_t o = 0;

    while (pos < len) {
        size_t start = pos;
        uint64_t key;
        if (!read_varint(in, len, &pos, &key) || (key >> 3) == 0)
            return -1;
        size_t key_len = pos - start;
        pb_wire_type_t wire_type = (pb_wire_type_t)(key & 7);
        bool known = have_fields && pb_field_iter_find(&it, (uint32_t)(key >> 3));

        if (wire_type != PB_WT_STRING) {
            /* A scalar: copied verbatim. */
            uint64_t ignored;
            if (wire_type == PB_WT_VARINT) {
                if (!read_varint(in, len, &pos, &ignored))
                    return -1;
            } else if (wire_type == PB_WT_64BIT || wire_type == PB_WT_32BIT) {
                size_t width = wire_type == PB_WT_64BIT ? 8 : 4;
                if (len - pos < width)
                    return -1;
                pos += width;
            } else {
                return -1; /* groups: nanopb refuses them too */
            }
            if (out)
                memcpy(out + o, in + start, pos - start);
            o += pos - start;
            continue;
        }

        size_t len_at = pos;
        uint64_t n;
        if (!read_varint(in, len, &pos, &n) || n > len - pos)
            return -1;
        size_t prefix_len = pos - len_at;
        const uint8_t *val = in + pos;
        pos += (size_t)n;

        /* A static array holds `array_size` elements; nanopb fails the frame
         * on the next one, so it is dropped here instead. Packed scalars are
         * one record for the whole array and are not counted. */
        if (known && PB_HTYPE(it.type) == PB_HTYPE_REPEATED && PB_ATYPE(it.type) == PB_ATYPE_STATIC &&
            PB_LTYPE(it.type) > PB_LTYPE_LAST_PACKABLE && it.index < CLAMP_MAX_FIELDS) {
            if (seen[it.index] >= it.array_size)
                continue;
            seen[it.index]++;
        }

        if (out)
            memcpy(out + o, in + start, key_len);

        if (known && PB_LTYPE_IS_SUBMSG(it.type) && it.submsg_desc && depth < CLAMP_MAX_DEPTH) {
            uint8_t *body = out ? out + o + key_len + prefix_len : NULL;
            long sub = clamp(val, (size_t)n, it.submsg_desc, body, depth + 1);
            if (sub < 0)
                return -1;
            size_t sub_prefix = varint_len((uint64_t)sub);
            if (out) {
                put_varint(out + o + key_len, (uint64_t)sub);
                if (sub_prefix < prefix_len)
                    memmove(out + o + key_len + sub_prefix, body, (size_t)sub);
            }
            o += key_len + sub_prefix + (size_t)sub;
            continue;
        }

        size_t keep = (size_t)n;
        if (known && PB_ATYPE(it.type) == PB_ATYPE_STATIC && PB_LTYPE(it.type) == PB_LTYPE_STRING && it.data_size > 0)
            keep = utf8_cut(val, keep, (size_t)it.data_size - 1); /* one byte for the NUL */
        if (out) {
            size_t p = put_varint(out + o + key_len, keep);
            memcpy(out + o + key_len + p, val, keep);
        }
        o += key_len + varint_len(keep) + keep;
    }
    return (long)o;
}

const uint8_t *wire_clamp(const uint8_t *bytes, size_t *len, const pb_msgdesc_t *desc) {
    long need = clamp(bytes, *len, desc, NULL, 0);
    if (need < 0)
        return NULL;
    /* Clamping only ever shortens, so an unchanged length means nothing was cut. */
    if ((size_t)need == *len)
        return bytes;
    uint8_t *out = malloc(*len);
    if (!out)
        return NULL;
    *len = (size_t)clamp(bytes, *len, desc, out, 0);
    return out;
}
