package com.moumantai.glasses.renderer

import com.moumantai.protocol.v1.DynamicBool
import com.moumantai.protocol.v1.DynamicDouble
import com.moumantai.protocol.v1.DynamicInt32
import com.moumantai.protocol.v1.DynamicString

/**
 * Resolves Wire-typed dynamic values and JSON-Pointer paths against face data
 * and list-item scopes (mirrors `clients/wear-os/.../DynamicResolver.kt`).
 */
fun resolveDynamic(
    d: DynamicString?,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
): String? {
    if (d == null) return null
    d.literal?.let { return it }
    val p = d.path ?: return null
    return resolvePath(p, data, itemScope)?.toString()
}

fun resolveDynamic(
    d: DynamicBool?,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
    default: Boolean = false,
): Boolean {
    if (d == null) return default
    d.literal?.let { return it }
    val p = d.path ?: return default
    return when (val v = resolvePath(p, data, itemScope)) {
        is Boolean -> v
        is String -> v.toBooleanStrictOrNull() ?: default
        is Number -> v.toInt() != 0
        else -> default
    }
}

fun resolveDynamic(
    d: DynamicInt32?,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
    default: Int = 0,
): Int {
    if (d == null) return default
    d.literal?.let { return it }
    val p = d.path ?: return default
    return when (val v = resolvePath(p, data, itemScope)) {
        is Number -> v.toInt()
        is String -> v.toIntOrNull() ?: v.toDoubleOrNull()?.toInt() ?: default
        is Boolean -> if (v) 1 else 0
        else -> default
    }
}

fun resolveDynamic(
    d: DynamicDouble?,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
    default: Double = 0.0,
): Double {
    if (d == null) return default
    d.literal?.let { return it }
    val p = d.path ?: return default
    return when (val v = resolvePath(p, data, itemScope)) {
        is Number -> v.toDouble()
        is String -> v.toDoubleOrNull() ?: default
        is Boolean -> if (v) 1.0 else 0.0
        else -> default
    }
}

fun resolvePath(
    path: String,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
): Any? = when {
    path.startsWith("/") -> resolveAbsolutePath(path, data)
    path.startsWith("$.") -> itemScope?.get(path.removePrefix("$."))
    else -> itemScope?.get(path)
}

fun resolveAbsolutePath(
    pointer: String,
    data: Any?,
): Any? {
    if (pointer.isEmpty() || pointer == "/") return data
    val parts = pointer.split("/").drop(1)
    var current: Any? = data
    for (part in parts) {
        if (current == null) return null
        val key = part.replace("~1", "/").replace("~0", "~")
        current = when (current) {
            is Map<*, *> -> current[key]
            is List<*> -> {
                val index = key.toIntOrNull() ?: return null
                if (index in current.indices) current[index] else null
            }
            else -> return null
        }
    }
    return current
}

/**
 * Resolve `{path: "..."}` placeholders inside an `Action.args` map against
 * face data + itemScope before sending `InvokeActionMsg`.
 */
fun resolveActionArgs(
    args: Map<String, *>?,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
): Map<String, Any?>? {
    if (args.isNullOrEmpty()) return null
    return args.mapValues { (_, v) -> resolveArgValue(v, data, itemScope) }
}

private fun resolveArgValue(
    value: Any?,
    data: Map<String, Any?>,
    itemScope: Map<String, Any?>?,
): Any? = when (value) {
    is Map<*, *> -> {
        val path = value["path"] as? String
        if (value.size == 1 && path != null) {
            resolvePath(path, data, itemScope)
        } else {
            value.entries.associate { (k, v) -> k.toString() to resolveArgValue(v, data, itemScope) }
        }
    }
    is List<*> -> value.map { resolveArgValue(it, data, itemScope) }
    else -> value
}
