package com.moumantai.glasses.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.moumantai.glasses.BuildConfig
import com.moumantai.glasses.renderer.HudItem
import com.moumantai.glasses.state.GlassesRoute
import com.moumantai.glasses.state.GlassesUiState
import com.moumantai.glasses.state.HwActionItem
import com.moumantai.glasses.theme.HudMetrics
import com.moumantai.glasses.theme.HudPalette
import com.moumantai.glasses.theme.HudType
import com.moumantai.glasses.transport.GlassesTransport

@Composable
fun GlassesHudScreen(
    state: GlassesUiState,
    onSelectLauncher: (Int) -> Unit,
    onSelectAppFocus: (Int) -> Unit,
    onSelectToolsFocus: (Int) -> Unit,
    onBack: () -> Unit = {},
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(HudPalette.Background)
            .padding(horizontal = HudMetrics.SafeHorizontal, vertical = HudMetrics.SafeVertical),
    ) {
        when {
            state.pairingCode != null -> PairingView(state)
            state.connectionState != GlassesTransport.ConnectionState.CONNECTED && state.route == GlassesRoute.Launcher -> {
                ConnectingView(state)
            }
            else -> when (state.route) {
                GlassesRoute.Launcher -> LauncherView(state, onSelectLauncher)
                is GlassesRoute.AppHud -> MiniAppHudView(state, onSelectAppFocus, onBack)
                GlassesRoute.Tools -> ToolsView(state, onSelectToolsFocus)
            }
        }
    }
}

@Composable
private fun PairingView(state: GlassesUiState) {
    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        BasicText(text = "MOUMANTAI", style = HudType.Caption)
        Spacer(modifier = Modifier.height(14.dp))
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(HudMetrics.CardRadius)
                .border(HudMetrics.FocusBorderWidth, HudPalette.Ink100, HudMetrics.CardRadius)
                .background(HudPalette.Ink12)
                .padding(vertical = 22.dp, horizontal = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                BasicText(text = "Approve on host", style = HudType.Body)
                Spacer(modifier = Modifier.height(10.dp))
                BasicText(text = state.pairingCode ?: "----", style = HudType.PairingCode)
            }
        }
        Spacer(modifier = Modifier.height(14.dp))
        BasicText(
            text = state.serverUrl,
            style = HudType.Caption,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun ConnectingView(state: GlassesUiState) {
    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        BasicText(text = "MOUMANTAI", style = HudType.Title)
        Spacer(modifier = Modifier.height(10.dp))
        val msg = if (state.connectionState == GlassesTransport.ConnectionState.CONNECTING) {
            "Connecting…"
        } else {
            "Waiting for host…"
        }
        BasicText(text = msg, style = HudType.Body)
        Spacer(modifier = Modifier.height(14.dp))
        BasicText(
            text = state.serverUrl,
            style = HudType.Caption,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (BuildConfig.DEBUG) {
            state.telemetry.lanIp?.let { ip ->
                Spacer(modifier = Modifier.height(4.dp))
                BasicText(text = "http://$ip:8765", style = HudType.Caption)
            }
        }
    }
}

@Composable
private fun LauncherView(
    state: GlassesUiState,
    onSelectLauncher: (Int) -> Unit,
) {
    val listState = rememberLazyListState()
    LaunchedEffect(state.launcherFocusIndex) {
        listState.animateScrollToItem(state.launcherFocusIndex.coerceAtLeast(0))
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Centered quiet status strip so the eye settles straight into the optical sweet spot.
        val bat = if (state.telemetry.batteryPct >= 0) "${state.telemetry.batteryPct}%" else "--"
        BasicText(
            text = "MOUMANTAI  ·  ● $bat",
            style = HudType.Caption.copy(textAlign = TextAlign.Center),
            maxLines = 1,
        )

        Spacer(modifier = Modifier.height(10.dp))

        val entries = state.apps.map { it.label } + "Tools"
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            itemsIndexed(entries) { idx, label ->
                val focused = idx == state.launcherFocusIndex
                val isTools = idx == state.apps.size
                FocusCard(
                    focused = focused,
                    onClick = { onSelectLauncher(idx) },
                ) {
                    Box(modifier = Modifier.fillMaxWidth()) {
                        BasicText(
                            text = label,
                            style = (if (focused) HudType.ItemFocused else HudType.ItemUnfocused)
                                .copy(textAlign = TextAlign.Center),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .align(Alignment.Center)
                                .padding(horizontal = 20.dp),
                        )
                        BasicText(
                            text = if (isTools) "⚙" else "›",
                            style = if (focused) HudType.ItemFocused else HudType.Caption,
                            modifier = Modifier.align(Alignment.CenterEnd),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MiniAppHudView(
    state: GlassesUiState,
    onSelectAppFocus: (Int) -> Unit,
    onBack: () -> Unit,
) {
    val listState = rememberLazyListState()
    val flattened = state.activeFlattenedFace
    val contentItems = flattened?.items.orEmpty()
    val snapIdx = state.snapFocusIndex
    val switcherIdx = state.faceSwitcherFocusIndex
    val contentOffset = if (state.hasTopSnap && snapIdx != null) 1 else 0
    val contentCount = if (contentItems.isNotEmpty()) contentItems.size else 1
    val footerLazyIndex = contentOffset + contentCount

    LaunchedEffect(state.appFocusIndex, flattened, state.hasTopSnap) {
        when {
            snapIdx != null && state.appFocusIndex == snapIdx -> {
                listState.animateScrollToItem(0)
            }
            state.appFocusIndex == state.micFocusIndex || state.appFocusIndex == switcherIdx -> {
                listState.animateScrollToItem(footerLazyIndex)
            }
            else -> {
                val targetLazy = flattened?.lazyIndexForFocus(state.appFocusIndex)
                if (targetLazy != null) {
                    listState.animateScrollToItem(contentOffset + targetLazy)
                }
            }
        }
    }

    Column(modifier = Modifier.fillMaxSize()) {
        // Slim, non-focusable 22dp status header (0 wasted focus stops; 2× tap ENTER pops Back).
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(22.dp)
                .clickable(onClick = onBack),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            BasicText(
                text = state.activeFaceLabel.ifBlank { "Loading…" },
                style = HudType.Title,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            val navHint = when {
                state.activeFaceCount > 1 && state.activeFaceIndex > 0 -> {
                    "‹ ${state.activeFaceIndex + 1}/${state.activeFaceCount} · 2× back"
                }
                state.activeFaceCount > 1 -> {
                    "${state.activeFaceIndex + 1}/${state.activeFaceCount} · 2× back"
                }
                else -> "2× back"
            }
            BasicText(
                text = navHint,
                style = HudType.Caption,
                maxLines = 1,
            )
        }

        Spacer(modifier = Modifier.height(6.dp))
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(1.dp)
                .background(HudPalette.Ink24),
        )
        Spacer(modifier = Modifier.height(8.dp))

        if (state.isRecordingVoice) {
            val elapsedSec = state.voiceElapsedMs / 1000.0
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(HudMetrics.CardRadius)
                    .background(HudPalette.Ink12)
                    .border(HudMetrics.FocusBorderWidth, HudPalette.Ink100, HudMetrics.CardRadius)
                    .clickable { onSelectAppFocus(state.micFocusIndex) }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    BasicText(
                        text = "● LISTENING · Tap to send",
                        style = HudType.ItemFocused,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    BasicText(
                        text = "${"%.1f".format(elapsedSec)}s",
                        style = HudType.Mono.copy(color = HudPalette.Ink100),
                        maxLines = 1,
                    )
                }
            }
            Spacer(modifier = Modifier.height(8.dp))
        }

        // Optical sweet-spot centered content + compact footer utility row.
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (state.hasTopSnap && snapIdx != null) {
                item(key = "hud-top-snap") {
                    val snapLabel = if (state.isSnapping) "Snapping…" else "◎ Snap POV"
                    HudActionPill(
                        label = snapLabel,
                        focused = state.appFocusIndex == snapIdx,
                        active = state.isSnapping,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { onSelectAppFocus(snapIdx) },
                    )
                }
            }

            if (contentItems.isEmpty()) {
                item(key = "hud-empty") {
                    BasicText(
                        text = if (flattened == null) "Loading…" else "Nothing here yet",
                        style = HudType.Body.copy(textAlign = TextAlign.Center),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 12.dp),
                    )
                }
            } else {
                itemsIndexed(contentItems, key = { _, item -> item.key }) { _, item ->
                    RenderHudItem(
                        item = item,
                        activeFocusIndex = state.appFocusIndex,
                        onSelectFocus = onSelectAppFocus,
                    )
                }
            }

            item(key = "hud-footer-controls") {
                val micLabel = if (state.isRecordingVoice) "● Send" else "◉ Mic"
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (switcherIdx != null) {
                        HudActionPill(
                            label = micLabel,
                            focused = state.appFocusIndex == state.micFocusIndex,
                            active = state.isRecordingVoice,
                            modifier = Modifier.weight(1f),
                            onClick = { onSelectAppFocus(state.micFocusIndex) },
                        )
                        HudActionPill(
                            label = "Views ${state.activeFaceIndex + 1}/${state.activeFaceCount} ›",
                            focused = state.appFocusIndex == switcherIdx,
                            active = false,
                            modifier = Modifier.weight(1f),
                            onClick = { onSelectAppFocus(switcherIdx) },
                        )
                    } else {
                        HudActionPill(
                            label = micLabel,
                            focused = state.appFocusIndex == state.micFocusIndex,
                            active = state.isRecordingVoice,
                            modifier = Modifier.fillMaxWidth(0.62f),
                            onClick = { onSelectAppFocus(state.micFocusIndex) },
                        )
                    }
                }
            }
        }

        val bannerMessage = if (state.isRecordingVoice) null else (state.hudNotice ?: state.toast)
        val isHudNotice = state.hudNotice != null && !state.isRecordingVoice
        bannerMessage?.let { msg ->
            Spacer(modifier = Modifier.height(8.dp))
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(HudMetrics.CardRadius)
                    .background(if (isHudNotice) HudPalette.Ink12 else HudPalette.Background)
                    .border(
                        width = if (isHudNotice) HudMetrics.FocusBorderWidth else HudMetrics.SubtleBorderWidth,
                        color = if (isHudNotice) HudPalette.Ink100 else HudPalette.Ink48,
                        shape = HudMetrics.CardRadius,
                    )
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                BasicText(
                    text = msg,
                    style = (if (isHudNotice) HudType.Body.copy(color = HudPalette.Ink100) else HudType.Caption)
                        .copy(textAlign = TextAlign.Center),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun RenderHudItem(
    item: HudItem,
    activeFocusIndex: Int,
    onSelectFocus: (Int) -> Unit,
) {
    val focused = item.focusIndex != null && item.focusIndex == activeFocusIndex
    when (item) {
        is HudItem.Heading -> {
            BasicText(
                text = item.text,
                style = HudType.Title.copy(textAlign = TextAlign.Center),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp, bottom = 2.dp),
            )
        }

        is HudItem.BodyText -> {
            BasicText(
                text = item.text,
                style = (if (item.muted) HudType.Caption else HudType.Body)
                    .copy(textAlign = TextAlign.Center),
                modifier = Modifier.fillMaxWidth(),
            )
        }

        is HudItem.MetricRow -> {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(HudMetrics.CardRadius)
                    .border(HudMetrics.SubtleBorderWidth, HudPalette.Ink24, HudMetrics.CardRadius)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                item.cells.forEach { cell ->
                    BasicText(
                        text = cell,
                        style = HudType.Body.copy(textAlign = TextAlign.Center),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        is HudItem.Progress -> {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (!item.label.isNullOrBlank() || !item.sublabel.isNullOrBlank()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        BasicText(text = item.label.orEmpty(), style = HudType.Body)
                        item.sublabel?.let { BasicText(text = it, style = HudType.Caption) }
                    }
                }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(HudMetrics.PillRadius)
                        .background(HudPalette.Ink24),
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(item.fraction.coerceIn(0f, 1f))
                            .background(HudPalette.Ink100),
                    )
                }
            }
        }

        is HudItem.CardSummary -> {
            FocusCard(
                focused = focused,
                interactive = item.focusIndex != null,
                onClick = { item.focusIndex?.let(onSelectFocus) },
            ) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    BasicText(
                        text = item.title,
                        style = (if (focused) HudType.ItemFocused else HudType.ItemUnfocused)
                            .copy(textAlign = TextAlign.Center),
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    item.lines.forEach { line ->
                        BasicText(
                            text = line,
                            style = HudType.Caption.copy(textAlign = TextAlign.Center),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        is HudItem.ActionRow -> {
            FocusCard(
                focused = focused,
                interactive = true,
                onClick = { onSelectFocus(item.focusIndex) },
            ) {
                if (item.isPill && item.subtitle == null && item.trailingGlyph == null) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    ) {
                        item.leadingGlyph?.let { glyph ->
                            BasicText(
                                text = glyph,
                                style = if (focused || item.selected) HudType.ItemFocused else HudType.Body,
                            )
                        }
                        BasicText(
                            text = item.title,
                            style = (if (focused) HudType.ItemFocused else HudType.ItemUnfocused)
                                .copy(textAlign = TextAlign.Center),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        item.leadingGlyph?.let { glyph ->
                            BasicText(
                                text = glyph,
                                style = if (focused || item.selected) HudType.ItemFocused else HudType.Body,
                            )
                        }
                        Column(modifier = Modifier.weight(1f)) {
                            BasicText(
                                text = item.title,
                                style = if (focused) HudType.ItemFocused else HudType.ItemUnfocused,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            item.subtitle?.let { sub ->
                                Spacer(modifier = Modifier.height(2.dp))
                                BasicText(
                                    text = sub,
                                    style = HudType.Caption,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        item.trailingGlyph?.let { glyph ->
                            BasicText(
                                text = glyph,
                                style = if (focused) HudType.ItemFocused else HudType.Caption,
                            )
                        }
                    }
                }
            }
        }

        is HudItem.ActionStrip -> {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                item.buttons.forEach { btn ->
                    val btnFocused = btn.focusIndex == activeFocusIndex
                    val display = if (btn.glyph != null) "${btn.glyph} ${btn.label}" else btn.label
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .clip(HudMetrics.PillRadius)
                            .background(if (btnFocused) HudPalette.Ink12 else HudPalette.Background)
                            .border(
                                width = if (btnFocused) HudMetrics.FocusBorderWidth else HudMetrics.SubtleBorderWidth,
                                color = when {
                                    btnFocused -> HudPalette.Ink100
                                    btn.selected -> HudPalette.Ink72
                                    else -> HudPalette.Ink24
                                },
                                shape = HudMetrics.PillRadius,
                            )
                            .clickable { onSelectFocus(btn.focusIndex) }
                            .padding(horizontal = 8.dp, vertical = 7.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        BasicText(
                            text = display,
                            style = when {
                                btnFocused -> HudType.Body.copy(color = HudPalette.Ink100, textAlign = TextAlign.Center)
                                btn.selected -> HudType.Body.copy(textAlign = TextAlign.Center)
                                else -> HudType.Caption.copy(textAlign = TextAlign.Center)
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        is HudItem.Divider -> {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp)
                    .height(1.dp)
                    .background(HudPalette.Ink24),
            )
        }
    }
}

@Composable
private fun ToolsView(
    state: GlassesUiState,
    onSelectToolsFocus: (Int) -> Unit,
) {
    val t = state.telemetry
    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            HudPill(
                label = "‹ Apps",
                focused = state.toolsFocusIndex == 0,
                onClick = { onSelectToolsFocus(0) },
            )
            BasicText(text = "Tools", style = HudType.Title)
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(HudMetrics.CardRadius)
                .border(HudMetrics.SubtleBorderWidth, HudPalette.Ink24, HudMetrics.CardRadius)
                .padding(12.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                BasicText(text = "Host: ${state.serverUrl}", style = HudType.Mono, maxLines = 1, overflow = TextOverflow.Ellipsis)
                BasicText(
                    text = if (BuildConfig.DEBUG) "Web:  http://${t.lanIp ?: "--"}:8765" else "Web:  disabled (release)",
                    style = HudType.Mono,
                )
                BasicText(text = "Bat:  ${t.batteryPct}%  RAM: ${t.freeRamMb}/${t.totalRamMb} MB", style = HudType.Mono)
            }
        }

        HwActionItem.entries.forEachIndexed { idx, item ->
            val slot = idx + 1
            val focused = state.toolsFocusIndex == slot
            FocusCard(focused = focused, onClick = { onSelectToolsFocus(slot) }) {
                BasicText(
                    text = item.label,
                    style = if (focused) HudType.ItemFocused else HudType.ItemUnfocused,
                )
            }
        }

        if (state.cameraStatus != "idle" || state.micStatus != "idle") {
            Spacer(modifier = Modifier.height(2.dp))
            if (state.cameraStatus != "idle") {
                BasicText(text = "Cam: ${state.cameraStatus}", style = HudType.Caption)
            }
            if (state.micStatus != "idle") {
                BasicText(text = "Mic: ${state.micStatus}", style = HudType.Caption)
            }
        }
    }
}

@Composable
private fun FocusCard(
    focused: Boolean,
    interactive: Boolean = true,
    onClick: () -> Unit,
    content: @Composable () -> Unit,
) {
    val borderColor = when {
        focused -> HudPalette.Ink100
        interactive -> HudPalette.Ink24
        else -> HudPalette.Ink24
    }
    val borderWidth = if (focused) HudMetrics.FocusBorderWidth else HudMetrics.SubtleBorderWidth
    val bg = if (focused) HudPalette.Ink12 else HudPalette.Background
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(HudMetrics.CardRadius)
            .background(bg)
            .border(borderWidth, borderColor, HudMetrics.CardRadius)
            .then(if (interactive) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 12.dp, vertical = 9.dp),
    ) {
        content()
    }
}

@Composable
private fun HudPill(
    label: String,
    focused: Boolean,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .clip(HudMetrics.PillRadius)
            .background(if (focused) HudPalette.Ink12 else HudPalette.Background)
            .border(
                width = if (focused) HudMetrics.FocusBorderWidth else HudMetrics.SubtleBorderWidth,
                color = if (focused) HudPalette.Ink100 else HudPalette.Ink24,
                shape = HudMetrics.PillRadius,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 5.dp),
    ) {
        BasicText(
            text = label,
            style = if (focused) HudType.Body.copy(color = HudPalette.Ink100) else HudType.Caption,
            maxLines = 1,
        )
    }
}

@Composable
private fun HudActionPill(
    label: String,
    focused: Boolean,
    active: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val highlighted = focused || active
    Box(
        modifier = modifier
            .clip(HudMetrics.PillRadius)
            .background(if (highlighted) HudPalette.Ink12 else HudPalette.Background)
            .border(
                width = if (highlighted) HudMetrics.FocusBorderWidth else HudMetrics.SubtleBorderWidth,
                color = when {
                    highlighted -> HudPalette.Ink100
                    else -> HudPalette.Ink48
                },
                shape = HudMetrics.PillRadius,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        BasicText(
            text = label,
            style = if (highlighted) HudType.Body.copy(color = HudPalette.Ink100) else HudType.Body,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
