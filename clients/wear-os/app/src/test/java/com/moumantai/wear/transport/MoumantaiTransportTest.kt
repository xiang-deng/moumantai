package com.moumantai.wear.transport

import com.moumantai.protocol.v1.ClientMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Targets the one seam every outbound envelope passes through:
 * [MoumantaiTransport.sendEnvelope]. `FakeTransport` implements the
 * `Transport` interface independently, so the real `MoumantaiTransport` body
 * that maps a call's arguments onto wire fields never runs under test. These
 * tests let that body run and only intercept the socket write, so a bug like
 * putting `clientCommandId` in `action_id` instead of `actionId` is caught
 * here.
 */
class MoumantaiTransportTest {

    private class CapturingTransport : MoumantaiTransport() {
        val sent = mutableListOf<ClientMessage>()

        override fun sendEnvelope(envelope: ClientMessage) {
            sent += envelope
        }
    }

    @Test
    fun `sendInvokeAction maps each argument to its own wire field`() {
        val transport = CapturingTransport()

        transport.sendInvokeAction(
            actionId = "add-btn",
            args = null,
            sourceFaceId = "face-1",
            clientCommandId = "req-1",
            appId = "spend-tracker",
            appBuild = null,
            ask = null,
        )

        assertEquals(1, transport.sent.size)
        val invokeAction = transport.sent.single().invoke_action
        requireNotNull(invokeAction)
        // The transposition this test exists to catch: action_id must be the
        // COMPONENT id, never the client request id.
        assertEquals("add-btn", invokeAction.action_id)
        assertEquals("req-1", invokeAction.client_command_id)
        assertEquals("face-1", invokeAction.face_id)
        assertEquals("spend-tracker", invokeAction.app_id)
        // Absent, not 0 — the host distinguishes "no claim" from "claims build 0".
        assertNull(invokeAction.app_build)
    }

    @Test
    fun `sendInvokeAction forwards an explicit appBuild`() {
        val transport = CapturingTransport()

        transport.sendInvokeAction(
            actionId = "add-btn",
            args = null,
            sourceFaceId = "face-1",
            clientCommandId = "req-1",
            appId = "spend-tracker",
            appBuild = 7L,
            ask = null,
        )

        assertEquals(7L, transport.sent.single().invoke_action?.app_build)
    }

    @Test
    fun `sendChatInput maps text and clientMsgId to their own wire fields`() {
        val transport = CapturingTransport()

        transport.sendChatInput(
            scope = "home",
            text = "hello there",
            clientMsgId = "msg-1",
            originConversationId = null,
        )

        val chatInput = transport.sent.single().chat_input
        requireNotNull(chatInput)
        assertEquals("hello there", chatInput.text)
        assertEquals("msg-1", chatInput.client_msg_id)
        assertEquals("home", chatInput.scope)
    }

    @Test
    fun `sendViewing maps scope to its wire field`() {
        val transport = CapturingTransport()

        transport.sendViewing("app:spend-tracker")

        val viewing = transport.sent.single().viewing
        requireNotNull(viewing)
        assertEquals("app:spend-tracker", viewing.scope)
    }
}
