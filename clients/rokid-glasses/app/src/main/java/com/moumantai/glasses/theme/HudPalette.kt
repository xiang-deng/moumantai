package com.moumantai.glasses.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Rokid Glasses monochrome green waveguide design tokens (`480x640 @ 240dpi`).
 *
 * Optical physics rules:
 *  - Pure black (`#000000`) emits zero light -> completely transparent.
 *  - Single `#40FF5E` luminance channel uses opacity steps (100 / 72 / 48 / 24 / 12%)
 *    plus thin rounded strokes instead of filled opaque blocks.
 *  - Keep interactive content inside the comfortable central FOV margins.
 */
object HudPalette {
    val Background = Color(0xFF000000)

    /** 100% primary green — active focus ring, primary headings, bright values. */
    val Ink100 = Color(0xFF40FF5E)

    /** 72% — readable body copy, list supporting text, secondary values. */
    val Ink72 = Color(0xB840FF5E)

    /** 48% — captions, unfocused list items, quiet status strip. */
    val Ink48 = Color(0x7A40FF5E)

    /** 24% — hairline dividers, unfocused card borders, progress tracks. */
    val Ink24 = Color(0x3D40FF5E)

    /** 12% — ultra-subtle focused card interior tint (never blocks real world). */
    val Ink12 = Color(0x1F40FF5E)
}

object HudMetrics {
    val SafeHorizontal = 18.dp
    val SafeVertical = 18.dp
    val CardRadius = RoundedCornerShape(10.dp)
    val PillRadius = RoundedCornerShape(18.dp)
    val FocusBorderWidth = 1.5.dp
    val SubtleBorderWidth = 1.dp
}

object HudType {
    val Hero = TextStyle(
        color = HudPalette.Ink100,
        fontSize = 24.sp,
        fontWeight = FontWeight.SemiBold,
        fontFamily = FontFamily.SansSerif,
        lineHeight = 28.sp,
    )
    val Title = TextStyle(
        color = HudPalette.Ink100,
        fontSize = 18.sp,
        fontWeight = FontWeight.SemiBold,
        fontFamily = FontFamily.SansSerif,
        lineHeight = 22.sp,
    )
    val ItemFocused = TextStyle(
        color = HudPalette.Ink100,
        fontSize = 17.sp,
        fontWeight = FontWeight.Medium,
        fontFamily = FontFamily.SansSerif,
        lineHeight = 21.sp,
    )
    val ItemUnfocused = TextStyle(
        color = HudPalette.Ink72,
        fontSize = 16.sp,
        fontWeight = FontWeight.Normal,
        fontFamily = FontFamily.SansSerif,
        lineHeight = 20.sp,
    )
    val Body = TextStyle(
        color = HudPalette.Ink72,
        fontSize = 15.sp,
        fontWeight = FontWeight.Normal,
        fontFamily = FontFamily.SansSerif,
        lineHeight = 19.sp,
    )
    val Caption = TextStyle(
        color = HudPalette.Ink48,
        fontSize = 12.sp,
        fontWeight = FontWeight.Normal,
        fontFamily = FontFamily.SansSerif,
        lineHeight = 15.sp,
    )
    val Mono = TextStyle(
        color = HudPalette.Ink72,
        fontSize = 13.sp,
        fontWeight = FontWeight.Normal,
        fontFamily = FontFamily.Monospace,
        lineHeight = 17.sp,
    )
    val PairingCode = TextStyle(
        color = HudPalette.Ink100,
        fontSize = 36.sp,
        fontWeight = FontWeight.Bold,
        fontFamily = FontFamily.Monospace,
        letterSpacing = 6.sp,
    )
}
