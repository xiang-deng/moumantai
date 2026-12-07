package com.moumantai.glasses.renderer

import com.moumantai.protocol.v1.Action
import com.moumantai.protocol.v1.ComponentDef
import com.moumantai.protocol.v1.FaceUpdateMsg
import com.moumantai.protocol.v1.Modifier as WireModifier

/** Target dispatched when the user taps (`ENTER`) a focused HUD control. */
data class HudActionTarget(
    val componentId: String,
    val action: Action,
    val itemScope: Map<String, Any?>?,
)

/**
 * Monochrome waveguide-friendly HUD items flattened from a Moumantai A2UI face tree.
 *
 * Interactive items carry a non-null [focusIndex] so 1D temple swipe steps cleanly
 * through every actionable control and auto-scrolls the focused item into the
 * central waveguide FOV.
 */
sealed class HudItem {
    abstract val key: String
    open val focusIndex: Int? = null
    open val actionTarget: HudActionTarget? = null

    data class Heading(
        override val key: String,
        val text: String,
    ) : HudItem()

    data class BodyText(
        override val key: String,
        val text: String,
        val muted: Boolean = false,
    ) : HudItem()

    data class MetricRow(
        override val key: String,
        val cells: List<String>,
    ) : HudItem()

    data class Progress(
        override val key: String,
        val label: String?,
        val sublabel: String?,
        val fraction: Float,
    ) : HudItem()

    data class CardSummary(
        override val key: String,
        val title: String,
        val lines: List<String>,
        override val focusIndex: Int? = null,
        override val actionTarget: HudActionTarget? = null,
    ) : HudItem()

    data class ActionRow(
        override val key: String,
        val title: String,
        val subtitle: String? = null,
        val leadingGlyph: String? = null,
        val trailingGlyph: String? = null,
        val isPill: Boolean = false,
        val selected: Boolean = false,
        override val focusIndex: Int,
        override val actionTarget: HudActionTarget? = null,
    ) : HudItem()

    /** Compact inline horizontal row of 1–3 chips/buttons (each individually 1D-focusable). */
    data class ActionStrip(
        override val key: String,
        val buttons: List<HudStripButton>,
    ) : HudItem()

    data class Divider(
        override val key: String,
    ) : HudItem()
}

data class HudStripButton(
    val label: String,
    val glyph: String? = null,
    val selected: Boolean = false,
    val focusIndex: Int,
    val actionTarget: HudActionTarget? = null,
)

data class FlattenedFace(
    val topBarTitle: String?,
    val items: List<HudItem>,
    val focusCount: Int,
) {
    fun actionForFocus(focusIndex: Int): HudActionTarget? {
        for (item in items) {
            if (item.focusIndex == focusIndex) return item.actionTarget
            if (item is HudItem.ActionStrip) {
                item.buttons.firstOrNull { it.focusIndex == focusIndex }?.let { return it.actionTarget }
            }
        }
        return null
    }

    fun lazyIndexForFocus(focusIndex: Int): Int? = items.indexOfFirst { item ->
        item.focusIndex == focusIndex ||
            (item is HudItem.ActionStrip && item.buttons.any { it.focusIndex == focusIndex })
    }.takeIf { it >= 0 }
}

/**
 * Walks a Wire [FaceUpdateMsg] and produces a clean, 1D-navigable Rokid HUD
 * item list (respecting visibility, JSON-Pointer bindings, and List templates).
 */
object GlassesFaceFlattener {

    fun flatten(
        face: FaceUpdateMsg,
        firstFocusIndex: Int = 1,
    ): FlattenedFace {
        if (face.components.isEmpty()) {
            return FlattenedFace(topBarTitle = null, items = emptyList(), focusCount = 0)
        }
        val byId = face.components.associateBy { it.id }

        @Suppress("UNCHECKED_CAST")
        val rootData: Map<String, Any?> = (face.data_ as? Map<String, Any?>) ?: emptyMap()
        val rootId = if (byId.containsKey("root")) "root" else face.components.first().id

        val out = mutableListOf<HudItem>()
        var nextFocus = firstFocusIndex
        var topBarTitle: String? = null
        var seq = 0

        fun nextKey(prefix: String): String = "$prefix-${seq++}"

        fun allocFocus(): Int = nextFocus++

        fun extractTexts(
            id: String,
            itemScope: Map<String, Any?>?,
            depth: Int = 0,
        ): List<String> {
            if (depth > 4) return emptyList()
            val def = byId[id] ?: return emptyList()
            val vis = def.hudModifier()?.visible
            if (vis != null && !resolveDynamic(vis, rootData, itemScope, default = true)) return emptyList()
            return when {
                def.text != null -> listOfNotNull(resolveDynamic(def.text.text, rootData, itemScope)?.takeIf { it.isNotBlank() })
                def.button != null -> listOfNotNull(resolveDynamic(def.button.text, rootData, itemScope)?.takeIf { it.isNotBlank() })
                def.chip != null -> listOfNotNull(resolveDynamic(def.chip.label, rootData, itemScope)?.takeIf { it.isNotBlank() })
                def.column != null -> def.column.children.flatMap { extractTexts(it, itemScope, depth + 1) }
                def.row != null -> def.row.children.flatMap { extractTexts(it, itemScope, depth + 1) }
                def.box != null -> def.box.children.flatMap { extractTexts(it, itemScope, depth + 1) }
                def.card != null -> def.card.children.flatMap { extractTexts(it, itemScope, depth + 1) }
                else -> emptyList()
            }
        }

        fun hasInteractiveDescendant(
            id: String,
            depth: Int = 0,
        ): Boolean {
            if (depth > 5) return false
            val def = byId[id] ?: return false
            if (def.button != null || def.chip != null || def.check_box != null || def.switch_toggle != null || def.list_item != null) {
                return true
            }
            val children = when {
                def.column != null -> def.column.children
                def.row != null -> def.row.children
                def.box != null -> def.box.children
                def.card != null -> def.card.children
                def.list != null -> listOfNotNull(def.list.children?.component_id)
                else -> emptyList()
            }
            return children.any { hasInteractiveDescendant(it, depth + 1) }
        }

        fun visit(
            id: String,
            itemScope: Map<String, Any?>?,
            itemScopePath: String?,
            depth: Int = 0,
        ) {
            if (depth > 16) return
            val def = byId[id] ?: return
            val vis = def.hudModifier()?.visible
            if (vis != null && !resolveDynamic(vis, rootData, itemScope, default = true)) return

            when {
                def.scaffold != null -> {
                    val s = def.scaffold
                    s.top_bar?.let { tbId ->
                        byId[tbId]?.top_bar?.let { tb ->
                            topBarTitle = resolveDynamic(tb.title, rootData, itemScope)?.takeIf { it.isNotBlank() }
                            tb.actions.forEach { visit(it, itemScope, itemScopePath, depth + 1) }
                        }
                    }
                    s.body?.let { visit(it, itemScope, itemScopePath, depth + 1) }
                    s.fab?.let { visit(it, itemScope, itemScopePath, depth + 1) }
                }

                def.top_bar != null -> {
                    val title = resolveDynamic(def.top_bar.title, rootData, itemScope)?.takeIf { it.isNotBlank() }
                    if (topBarTitle == null && title != null) {
                        topBarTitle = title
                    } else if (title != null) {
                        out.add(HudItem.Heading(nextKey("tb"), title))
                    }
                    def.top_bar.actions.forEach { visit(it, itemScope, itemScopePath, depth + 1) }
                }

                def.column != null -> {
                    def.column.children.forEach { visit(it, itemScope, itemScopePath, depth + 1) }
                }

                def.box != null -> {
                    def.box.children.forEach { visit(it, itemScope, itemScopePath, depth + 1) }
                }

                def.row != null -> {
                    val children = def.row.children
                    val visibleChildren = children.mapNotNull { cid ->
                        val cdef = byId[cid] ?: return@mapNotNull null
                        val cvis = cdef.hudModifier()?.visible
                        if (cvis != null && !resolveDynamic(cvis, rootData, itemScope, default = true)) {
                            null
                        } else {
                            cdef
                        }
                    }
                    val allSimpleControls = visibleChildren.isNotEmpty() &&
                        visibleChildren.all { it.button != null || it.chip != null }
                    if (allSimpleControls) {
                        // Keep button/chip rows compact and horizontal (chunked max 3 per row for 320dp HUD).
                        val buttons = visibleChildren.mapNotNull { cdef ->
                            when {
                                cdef.button != null -> {
                                    val label = resolveDynamic(cdef.button.text, rootData, itemScope)?.takeIf { it.isNotBlank() }
                                        ?: return@mapNotNull null
                                    HudStripButton(
                                        label = label,
                                        glyph = iconGlyph(resolveDynamic(cdef.button.icon, rootData, itemScope)),
                                        focusIndex = allocFocus(),
                                        actionTarget = cdef.button.action?.let { HudActionTarget(cdef.id, it, itemScope) },
                                    )
                                }
                                cdef.chip != null -> {
                                    val label = resolveDynamic(cdef.chip.label, rootData, itemScope)?.takeIf { it.isNotBlank() }
                                        ?: return@mapNotNull null
                                    val selected = resolveDynamic(cdef.chip.selected, rootData, itemScope)
                                    HudStripButton(
                                        label = label,
                                        glyph = if (selected) "●" else null,
                                        selected = selected,
                                        focusIndex = allocFocus(),
                                        actionTarget = cdef.chip.action?.let { HudActionTarget(cdef.id, it, itemScope) },
                                    )
                                }
                                else -> null
                            }
                        }
                        buttons.chunked(3).forEach { chunk ->
                            out.add(HudItem.ActionStrip(nextKey("strip-${def.id}"), chunk))
                        }
                    } else if (children.any { hasInteractiveDescendant(it) }) {
                        children.forEach { visit(it, itemScope, itemScopePath, depth + 1) }
                    } else {
                        val texts = children.flatMap { extractTexts(it, itemScope) }
                        if (texts.isNotEmpty()) {
                            out.add(HudItem.MetricRow(nextKey("row"), texts.take(3)))
                        }
                    }
                }

                def.card != null -> {
                    val card = def.card
                    val cardAction = card.action
                    val anyInteractiveChild = card.children.any { hasInteractiveDescendant(it) }
                    if (anyInteractiveChild) {
                        // Never swallow interactive buttons/chips inside a CardSummary even if the Card has a tap action.
                        card.children.forEach { visit(it, itemScope, itemScopePath, depth + 1) }
                    } else {
                        val texts = card.children.flatMap { extractTexts(it, itemScope) }
                        if (texts.isNotEmpty()) {
                            val title = texts.first()
                            val rest = texts.drop(1).take(3)
                            val target = cardAction?.let { HudActionTarget(def.id, it, itemScope) }
                            val focusIdx = if (target != null) allocFocus() else null
                            out.add(
                                HudItem.CardSummary(
                                    key = nextKey("card-${def.id}"),
                                    title = title,
                                    lines = rest,
                                    focusIndex = focusIdx,
                                    actionTarget = target,
                                ),
                            )
                        }
                    }
                }

                def.list != null -> {
                    val desc = def.list.children ?: return
                    val fullPath = when {
                        desc.path.startsWith("/") -> desc.path
                        itemScopePath != null -> "$itemScopePath/${desc.path}"
                        else -> "/${desc.path}"
                    }
                    val dataItems = (resolveAbsolutePath(fullPath, rootData) as? List<*>).orEmpty()
                    dataItems.forEachIndexed { idx, item ->
                        @Suppress("UNCHECKED_CAST")
                        val scope = (item as? Map<String, Any?>) ?: mapOf("value" to item)
                        visit(desc.component_id, scope, "$fullPath/$idx", depth + 1)
                    }
                }

                def.list_item != null -> {
                    val li = def.list_item
                    val headline = resolveDynamic(li.headline, rootData, itemScope) ?: ""
                    val supporting = resolveDynamic(li.supporting, rootData, itemScope)?.takeIf { it.isNotBlank() }
                    val glyph = iconGlyph(resolveDynamic(li.leading_icon, rootData, itemScope))
                    val target = li.action?.let { HudActionTarget(def.id, it, itemScope) }
                    if (target != null) {
                        out.add(
                            HudItem.ActionRow(
                                key = nextKey("li-${def.id}"),
                                title = headline,
                                subtitle = supporting,
                                leadingGlyph = glyph,
                                trailingGlyph = "›",
                                focusIndex = allocFocus(),
                                actionTarget = target,
                            ),
                        )
                    } else if (headline.isNotBlank() || supporting != null) {
                        out.add(
                            HudItem.CardSummary(
                                key = nextKey("li-${def.id}"),
                                title = if (glyph != null) "$glyph $headline" else headline,
                                lines = listOfNotNull(supporting),
                            ),
                        )
                    }
                }

                def.check_box != null -> {
                    val cb = def.check_box
                    val label = resolveDynamic(cb.label, rootData, itemScope) ?: ""
                    val checked = resolveDynamic(cb.checked, rootData, itemScope)
                    val target = cb.action?.let { HudActionTarget(def.id, it, itemScope) }
                    out.add(
                        HudItem.ActionRow(
                            key = nextKey("cb-${def.id}"),
                            title = label,
                            leadingGlyph = if (checked) "[✓]" else "[ ]",
                            selected = checked,
                            focusIndex = allocFocus(),
                            actionTarget = target,
                        ),
                    )
                }

                def.switch_toggle != null -> {
                    val sw = def.switch_toggle
                    val label = resolveDynamic(sw.label, rootData, itemScope) ?: ""
                    val checked = resolveDynamic(sw.checked, rootData, itemScope)
                    val target = sw.action?.let { HudActionTarget(def.id, it, itemScope) }
                    out.add(
                        HudItem.ActionRow(
                            key = nextKey("sw-${def.id}"),
                            title = label,
                            trailingGlyph = if (checked) "ON" else "OFF",
                            selected = checked,
                            focusIndex = allocFocus(),
                            actionTarget = target,
                        ),
                    )
                }

                def.button != null -> {
                    val btn = def.button
                    val label = resolveDynamic(btn.text, rootData, itemScope) ?: ""
                    if (label.isNotBlank()) {
                        val glyph = iconGlyph(resolveDynamic(btn.icon, rootData, itemScope))
                        val target = btn.action?.let { HudActionTarget(def.id, it, itemScope) }
                        out.add(
                            HudItem.ActionRow(
                                key = nextKey("btn-${def.id}"),
                                title = label,
                                leadingGlyph = glyph,
                                isPill = true,
                                focusIndex = allocFocus(),
                                actionTarget = target,
                            ),
                        )
                    }
                }

                def.chip != null -> {
                    val ch = def.chip
                    val label = resolveDynamic(ch.label, rootData, itemScope) ?: ""
                    if (label.isNotBlank()) {
                        val selected = resolveDynamic(ch.selected, rootData, itemScope)
                        val target = ch.action?.let { HudActionTarget(def.id, it, itemScope) }
                        out.add(
                            HudItem.ActionRow(
                                key = nextKey("chip-${def.id}"),
                                title = label,
                                leadingGlyph = if (selected) "●" else "○",
                                isPill = true,
                                selected = selected,
                                focusIndex = allocFocus(),
                                actionTarget = target,
                            ),
                        )
                    }
                }

                def.tabs != null -> {
                    val selected = resolveDynamic(def.tabs.selected, rootData, itemScope)
                    val tabId = def.tabs.tab_content.getOrNull(selected)
                    if (tabId != null) visit(tabId, itemScope, itemScopePath, depth + 1)
                }

                def.progress_bar != null -> {
                    val pb = def.progress_bar
                    val v = resolveDynamic(pb.value_, rootData, itemScope).toFloat()
                    val max = (pb.max ?: 100.0).toFloat()
                    val frac = if (max > 0f) (v / max).coerceIn(0f, 1f) else 0f
                    out.add(
                        HudItem.Progress(
                            key = nextKey("pb-${def.id}"),
                            label = resolveDynamic(pb.label, rootData, itemScope),
                            sublabel = null,
                            fraction = frac,
                        ),
                    )
                }

                def.progress_ring != null -> {
                    val pr = def.progress_ring
                    val v = resolveDynamic(pr.value_, rootData, itemScope).toFloat()
                    val max = (pr.max ?: 100.0).toFloat()
                    val frac = if (max > 0f) (v / max).coerceIn(0f, 1f) else 0f
                    out.add(
                        HudItem.Progress(
                            key = nextKey("pr-${def.id}"),
                            label = resolveDynamic(pr.label, rootData, itemScope),
                            sublabel = resolveDynamic(pr.sublabel, rootData, itemScope),
                            fraction = frac,
                        ),
                    )
                }

                def.text != null -> {
                    val text = resolveDynamic(def.text.text, rootData, itemScope)?.takeIf { it.isNotBlank() } ?: return
                    val typo = def.text.typography?.lowercase().orEmpty()
                    when {
                        typo.contains("headline") || typo.contains("display") || typo.contains("title") -> {
                            out.add(HudItem.Heading(nextKey("txt-${def.id}"), text))
                        }
                        typo.contains("caption") || typo.contains("label") -> {
                            out.add(HudItem.BodyText(nextKey("txt-${def.id}"), text, muted = true))
                        }
                        else -> {
                            out.add(HudItem.BodyText(nextKey("txt-${def.id}"), text, muted = false))
                        }
                    }
                }

                def.divider != null -> {
                    out.add(HudItem.Divider(nextKey("div-${def.id}")))
                }
            }
        }

        visit(rootId, null, null)
        return FlattenedFace(
            topBarTitle = topBarTitle,
            items = out,
            focusCount = nextFocus - firstFocusIndex,
        )
    }

    private fun iconGlyph(name: String?): String? = when (name?.lowercase()) {
        null, "" -> null
        "check", "check_circle", "done", "task_alt" -> "✓"
        "radio_button_unchecked", "circle" -> "○"
        "add", "plus" -> "+"
        "delete", "remove", "close" -> "×"
        "star", "favorite" -> "★"
        "schedule", "timer", "alarm", "access_time" -> "◷"
        "attach_money", "payments", "receipt", "account_balance_wallet" -> "$"
        "sports_basketball", "sports_soccer", "sports_football", "sports" -> "●"
        "chat", "mic", "voice_chat" -> "◎"
        "refresh", "sync" -> "↻"
        else -> "•"
    }

    private fun ComponentDef.hudModifier(): WireModifier? = when {
        text != null -> text.modifier
        icon != null -> icon.modifier
        divider != null -> divider.modifier
        column != null -> column.modifier
        row != null -> row.modifier
        card != null -> card.modifier
        box != null -> box.modifier
        scaffold != null -> scaffold.modifier
        top_bar != null -> top_bar.modifier
        button != null -> button.modifier
        chip != null -> chip.modifier
        check_box != null -> check_box.modifier
        switch_toggle != null -> switch_toggle.modifier
        tabs != null -> tabs.modifier
        list != null -> list.modifier
        list_item != null -> list_item.modifier
        progress_ring != null -> progress_ring.modifier
        progress_bar != null -> progress_bar.modifier
        else -> null
    }
}
