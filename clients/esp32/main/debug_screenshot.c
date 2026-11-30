#include "debug_screenshot.h"
#include "sdkconfig.h"

#if defined(CONFIG_MMT_DEBUG_SCREENSHOT) && CONFIG_MMT_DEBUG_SCREENSHOT

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_lvgl_port.h"
#include "esp_netif.h"
#include "lvgl.h"
#include "state.h"

static const char *TAG = "dbg_shot";
static httpd_handle_t s_server = NULL;

static void write_le16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)((v >> 8) & 0xFF);
}

static void write_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFF);
    p[1] = (uint8_t)((v >> 8) & 0xFF);
    p[2] = (uint8_t)((v >> 16) & 0xFF);
    p[3] = (uint8_t)((v >> 24) & 0xFF);
}

static esp_err_t handle_status(httpd_req_t *req) {
    const client_state_t *st = state_get();
    char buf[768];
    int pos = 0;
    uint32_t w = 320, h = 480;
    if (lvgl_port_lock(500)) {
        lv_obj_t *scr = lv_screen_active();
        if (scr) {
            w = (uint32_t)lv_obj_get_width(scr);
            h = (uint32_t)lv_obj_get_height(scr);
        }
        lvgl_port_unlock();
    }
    pos +=
        snprintf(buf + pos, sizeof(buf) - (size_t)pos, "{\"width\":%u,\"height\":%u,\"activeAppIndex\":%d,\"apps\":[",
                 (unsigned)w, (unsigned)h, st ? st->active_app_idx : -1);
    if (st) {
        for (int i = 0; i < st->num_apps && pos < (int)sizeof(buf) - 64; i++) {
            pos += snprintf(buf + pos, sizeof(buf) - (size_t)pos, "%s\"%s\"", i > 0 ? "," : "", st->apps[i].app_id);
        }
    }
    pos += snprintf(buf + pos, sizeof(buf) - (size_t)pos, "]}");
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, buf, pos);
}

static esp_err_t handle_screenshot(httpd_req_t *req) {
    /* Optional ?app=<idx> switches app tile before capturing. */
    char query[64];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) == ESP_OK) {
        char val[16];
        if (httpd_query_key_value(query, "app", val, sizeof(val)) == ESP_OK) {
            int idx = atoi(val);
            state_switch_app(idx);
            vTaskDelay(pdMS_TO_TICKS(450));
        }
    }

    uint32_t w = 0, h = 0, stride = 0;
    uint8_t *psram_buf = NULL;

    if (!lvgl_port_lock(2000)) {
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "LVGL lock timeout");
        return ESP_FAIL;
    }

    lv_obj_t *scr = lv_screen_active();
    if (!scr) {
        lvgl_port_unlock();
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "No active LVGL screen");
        return ESP_FAIL;
    }

    /* Flush any pending layout / redraw before snapshotting. */
    lv_obj_update_layout(scr);
    w = (uint32_t)lv_obj_get_width(scr);
    h = (uint32_t)lv_obj_get_height(scr);
    stride = lv_draw_buf_width_to_stride(w, LV_COLOR_FORMAT_RGB565);
    size_t buf_size = (size_t)stride * h;

    psram_buf = heap_caps_aligned_alloc(64, buf_size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!psram_buf) {
        lvgl_port_unlock();
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "PSRAM alloc failed");
        return ESP_ERR_NO_MEM;
    }

    lv_draw_buf_t draw_buf;
    lv_draw_buf_init(&draw_buf, w, h, LV_COLOR_FORMAT_RGB565, stride, psram_buf, (uint32_t)buf_size);
    ESP_LOGI(TAG, "Snapping %ux%u (stride=%u, %u bytes)", (unsigned)w, (unsigned)h, (unsigned)stride,
             (unsigned)buf_size);
    lv_result_t res = lv_snapshot_take_to_draw_buf(scr, LV_COLOR_FORMAT_RGB565, &draw_buf);
    lvgl_port_unlock();
    ESP_LOGI(TAG, "Snap result=%d", (int)res);

    if (res != LV_RESULT_OK) {
        heap_caps_free(psram_buf);
        httpd_resp_send_err(req, HTTPD_500_INTERNAL_SERVER_ERROR, "lv_snapshot_take_to_draw_buf failed");
        return ESP_FAIL;
    }

    /* Stream standard 24-bit top-down BMP (height = -h) in 16-row chunks. */
    uint32_t row_bytes = (w * 3u + 3u) & ~3u;
    uint32_t pixel_bytes = row_bytes * h;
    uint32_t file_size = 54u + pixel_bytes;

    uint8_t hdr[54];
    memset(hdr, 0, sizeof(hdr));
    hdr[0] = 'B';
    hdr[1] = 'M';
    write_le32(hdr + 2, file_size);
    write_le32(hdr + 10, 54u);
    write_le32(hdr + 14, 40u);
    write_le32(hdr + 18, w);
    write_le32(hdr + 22, (uint32_t)(-(int32_t)h)); /* top-down */
    write_le16(hdr + 26, 1u);
    write_le16(hdr + 28, 24u);
    write_le32(hdr + 34, pixel_bytes);

    httpd_resp_set_type(req, "image/bmp");
    esp_err_t err = httpd_resp_send_chunk(req, (const char *)hdr, sizeof(hdr));

    const uint32_t chunk_rows = 16;
    uint8_t *chunk = heap_caps_malloc(row_bytes * chunk_rows, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!chunk) {
        heap_caps_free(psram_buf);
        httpd_resp_send_chunk(req, NULL, 0);
        return ESP_ERR_NO_MEM;
    }

    for (uint32_t y = 0; err == ESP_OK && y < h; y += chunk_rows) {
        uint32_t rows = (y + chunk_rows <= h) ? chunk_rows : (h - y);
        for (uint32_t r = 0; r < rows; r++) {
            const uint16_t *src = (const uint16_t *)(psram_buf + (size_t)(y + r) * stride);
            uint8_t *dst = chunk + (size_t)r * row_bytes;
            for (uint32_t x = 0; x < w; x++) {
                uint16_t px = src[x];
                uint8_t red = (uint8_t)(((px >> 11) & 0x1Fu) * 255u / 31u);
                uint8_t grn = (uint8_t)(((px >> 5) & 0x3Fu) * 255u / 63u);
                uint8_t blu = (uint8_t)((px & 0x1Fu) * 255u / 31u);
                dst[x * 3 + 0] = blu;
                dst[x * 3 + 1] = grn;
                dst[x * 3 + 2] = red;
            }
            for (uint32_t pad = w * 3; pad < row_bytes; pad++) {
                dst[pad] = 0;
            }
        }
        err = httpd_resp_send_chunk(req, (const char *)chunk, (ssize_t)(rows * row_bytes));
    }

    heap_caps_free(chunk);
    heap_caps_free(psram_buf);
    if (err == ESP_OK) {
        err = httpd_resp_send_chunk(req, NULL, 0);
    }
    return err;
}

static void start_server_on_ip(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    (void)base;
    (void)id;
    const ip_event_got_ip_t *evt = (const ip_event_got_ip_t *)data;
    if (s_server) {
        if (evt) {
            ESP_LOGI(TAG, "Screenshot server ready: http://" IPSTR ":%d/screenshot", IP2STR(&evt->ip_info.ip),
                     CONFIG_MMT_DEBUG_SCREENSHOT_PORT);
        }
        return;
    }

    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.server_port = CONFIG_MMT_DEBUG_SCREENSHOT_PORT;
    cfg.stack_size = 16384;
    cfg.send_wait_timeout = 15;
    cfg.lru_purge_enable = true;

    if (httpd_start(&s_server, &cfg) != ESP_OK) {
        ESP_LOGW(TAG, "Failed to start debug screenshot HTTP server");
        return;
    }

    const httpd_uri_t shot_uri = {
        .uri = "/screenshot",
        .method = HTTP_GET,
        .handler = handle_screenshot,
        .user_ctx = NULL,
    };
    const httpd_uri_t status_uri = {
        .uri = "/status",
        .method = HTTP_GET,
        .handler = handle_status,
        .user_ctx = NULL,
    };
    httpd_register_uri_handler(s_server, &shot_uri);
    httpd_register_uri_handler(s_server, &status_uri);

    if (evt) {
        ESP_LOGI(TAG, "Screenshot server listening: http://" IPSTR ":%d/screenshot", IP2STR(&evt->ip_info.ip),
                 CONFIG_MMT_DEBUG_SCREENSHOT_PORT);
    }
}

void debug_screenshot_init(void) {
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, start_server_on_ip, NULL);
}

#else

void debug_screenshot_init(void) {
}

#endif
