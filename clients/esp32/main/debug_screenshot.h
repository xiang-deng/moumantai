#pragma once

/**
 * Start the debug HTTP screenshot server once Wi-Fi acquires an IP.
 *
 * Compiled as a no-op unless CONFIG_MMT_DEBUG_SCREENSHOT is enabled.
 * Endpoints:
 *   GET /screenshot[?app=<idx>]  — 24-bit BMP snapshot of the active LVGL screen
 *   GET /status                  — JSON summary of display size and loaded apps
 */
void debug_screenshot_init(void);
