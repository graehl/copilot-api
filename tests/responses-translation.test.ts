import { describe, expect, test } from "bun:test"

import type { AnthropicMessagesPayload } from "~/routes/messages/anthropic-types"
import type { ResponsesResult } from "~/services/copilot/create-responses"

import {
  translateAnthropicToResponses,
  translateResponsesToAnthropic,
} from "~/routes/messages/responses-translation"
import { hasInputImage } from "~/routes/responses/handler"

describe("Anthropic to Responses translation", () => {
  test("preserves a strict output schema and serial tool use", () => {
    const schema = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    }
    const translated = translateAnthropicToResponses({
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "Look up a value." }],
      max_tokens: 256,
      output_config: { format: { type: "json_schema", schema } },
      tool_choice: {
        type: "tool",
        name: "lookup",
        disable_parallel_tool_use: true,
      },
      tools: [{ name: "lookup", input_schema: schema, strict: true }],
    })
    expect(translated).toMatchObject({
      text: {
        format: { type: "json_schema", name: "response", strict: true, schema },
      },
      tool_choice: { type: "function", name: "lookup" },
      parallel_tool_calls: false,
      tools: [
        { type: "function", name: "lookup", parameters: schema, strict: true },
      ],
    })
  })

  test("preserves system context, assistant prefill, tools, and effort", () => {
    const payload: AnthropicMessagesPayload = {
      model: "gpt-5.6-terra",
      system: [
        { type: "text", text: "System one." },
        { type: "text", text: "System two." },
      ],
      messages: [
        { role: "user", content: "Find the answer." },
        {
          role: "assistant",
          content: [
            { type: "text", text: "I will search." },
            {
              type: "tool_use",
              id: "tool_1",
              name: "search",
              input: { query: "answer" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool_1",
              content: "Search result",
            },
            { type: "text", text: "Continue." },
          ],
        },
        { role: "assistant", content: "PREFIX:" },
      ],
      max_tokens: 4096,
      output_config: { effort: "max" },
      tools: [
        {
          name: "search",
          description: "Search the web",
          input_schema: {
            type: "object",
            properties: {
              query: { type: "string" },
            },
            required: ["query"],
          },
        },
        {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: 3,
          allowed_domains: ["example.com"],
          user_location: {
            type: "approximate",
            country: "US",
            timezone: "America/Los_Angeles",
          },
        },
      ],
      tool_choice: { type: "auto" },
      stream: true,
    }

    const translated = translateAnthropicToResponses(payload)

    expect(translated).toMatchObject({
      model: "gpt-5.6-terra",
      instructions: "System one.\n\nSystem two.",
      max_output_tokens: 4096,
      stream: true,
      store: false,
      reasoning: {
        effort: "max",
        summary: "auto",
      },
      tool_choice: "auto",
      include: [
        "reasoning.encrypted_content",
        "web_search_call.action.sources",
      ],
    })
    expect(translated.tools).toEqual([
      {
        type: "function",
        name: "search",
        description: "Search the web",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
          },
          required: ["query"],
        },
        strict: false,
      },
      {
        type: "web_search",
        filters: {
          allowed_domains: ["example.com"],
        },
        user_location: {
          type: "approximate",
          country: "US",
          timezone: "America/Los_Angeles",
        },
      },
    ])
    expect(translated.input).toEqual([
      {
        type: "message",
        role: "user",
        content: "Find the answer.",
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "I will search." }],
      },
      {
        type: "function_call",
        call_id: "tool_1",
        name: "search",
        arguments: '{"query":"answer"}',
        status: "completed",
      },
      {
        type: "function_call_output",
        call_id: "tool_1",
        output: "Search result",
        status: "completed",
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Continue." }],
      },
      {
        type: "message",
        role: "assistant",
        content: "PREFIX:",
      },
    ])
  })
})

describe("Anthropic to Responses translation: tool-result images", () => {
  test("keeps tool-result images structured, not inlined as base64 text", () => {
    const payload: AnthropicMessagesPayload = {
      model: "grok-4.7",
      messages: [
        { role: "user", content: "Look at the screenshot." },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tool_1", name: "Read", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool_1",
              content: [
                { type: "text", text: "shot.png" },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "AAAA",
                  },
                },
              ],
            },
          ],
        },
      ],
      max_tokens: 1024,
    }

    const translated = translateAnthropicToResponses(payload)
    expect(translated.input.at(-1)).toEqual({
      type: "function_call_output",
      call_id: "tool_1",
      output: [
        { type: "input_text", text: "shot.png" },
        {
          type: "input_image",
          image_url: "data:image/png;base64,AAAA",
          detail: "auto",
        },
      ],
      status: "completed",
    })
    expect(hasInputImage(translated.input)).toBeTrue()
  })
})

describe("Anthropic to Responses translation: tools and effort", () => {
  test("rejects web search exclusions that Responses cannot enforce", () => {
    const payload: AnthropicMessagesPayload = {
      model: "gpt-5.6-terra",
      messages: [{ role: "user", content: "Search." }],
      max_tokens: 1024,
      tools: [
        {
          type: "web_search_20250305",
          name: "web_search",
          blocked_domains: ["example.com"],
        },
      ],
    }

    expect(() => translateAnthropicToResponses(payload)).toThrow(
      "Copilot Responses web search does not support blocked_domains",
    )
  })

  test("does not invent a reasoning effort", () => {
    const payload: AnthropicMessagesPayload = {
      model: "gpt-5.6-terra",
      messages: [{ role: "user", content: "Answer directly." }],
      max_tokens: 1024,
    }

    expect(translateAnthropicToResponses(payload).reasoning).toBeUndefined()
    // No web search tool -> no sources include
    expect(translateAnthropicToResponses(payload).include).toEqual([
      "reasoning.encrypted_content",
    ])
  })

  test("preserves an explicit no-reasoning effort", () => {
    const payload: AnthropicMessagesPayload = {
      model: "gpt-5.6-terra",
      messages: [{ role: "user", content: "Answer directly." }],
      max_tokens: 1024,
      output_config: { effort: "none" },
    }

    expect(translateAnthropicToResponses(payload).reasoning).toEqual({
      effort: "none",
      summary: "auto",
    })
  })
})

describe("Anthropic system-role message to Responses", () => {
  test("keeps a trailing mid-conversation system message as system", () => {
    const translated = translateAnthropicToResponses({
      model: "gpt-5.6-terra",
      messages: [
        { role: "user", content: "Say hi." },
        {
          role: "system",
          content: [{ type: "text", text: "# Environment\nlinux" }],
        },
      ],
      max_tokens: 100,
    })
    expect(translated.input).toEqual([
      { type: "message", role: "user", content: "Say hi." },
      { type: "message", role: "system", content: "# Environment\nlinux" },
    ])
  })
})

describe("Responses to Anthropic translation", () => {
  test("replays signed reasoning with an empty summary unchanged", () => {
    const item = {
      type: "reasoning" as const,
      id: "rs_1",
      encrypted_content: "opaque",
      summary: [],
    }
    const response = translateResponsesToAnthropic({
      id: "resp_1",
      object: "response",
      model: "test",
      status: "completed",
      output: [item],
    })
    const replay = translateAnthropicToResponses({
      model: response.model,
      max_tokens: 64,
      messages: [{ role: "assistant", content: response.content }],
    })
    expect(replay.input).toEqual([item])
  })

  test("round-trips encrypted reasoning and tool calls", () => {
    const response: ResponsesResult = {
      id: "resp_1",
      object: "response",
      model: "gpt-5.6-terra",
      status: "completed",
      output: [
        {
          id: "reason_1",
          type: "reasoning",
          encrypted_content: "opaque",
          summary: [{ type: "summary_text", text: "I should search." }],
        },
        {
          id: "call_item_1",
          type: "function_call",
          call_id: "call_1",
          name: "search",
          arguments: '{"query":"latest"}',
          status: "completed",
        },
      ],
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        input_tokens_details: {
          cached_tokens: 20,
          cache_write_tokens: 10,
        },
      },
    }

    expect(translateResponsesToAnthropic(response)).toEqual({
      id: "resp_1",
      type: "message",
      role: "assistant",
      content: [
        {
          type: "thinking",
          thinking: "I should search.",
          signature: "opaque@reason_1",
        },
        {
          type: "tool_use",
          id: "call_1",
          name: "search",
          input: { query: "latest" },
        },
      ],
      model: "gpt-5.6-terra",
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 90,
        output_tokens: 30,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
      },
    })
  })

  test("translates web search calls into server tool blocks", () => {
    const response: ResponsesResult = {
      id: "resp_2",
      object: "response",
      model: "gpt-5.6-terra",
      status: "completed",
      output: [
        {
          id: "ws_1",
          type: "web_search_call",
          status: "completed",
          action: {
            type: "search",
            query: "weather boston",
            sources: [
              { url: "https://example.com/w", title: "Weather" },
              { type: "api", url: "" },
            ],
          },
        },
        {
          id: "msg_1",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "It is sunny." }],
        },
      ],
      usage: { input_tokens: 50, output_tokens: 20 },
    }

    const anthropic = translateResponsesToAnthropic(response)

    expect(anthropic.content).toEqual([
      {
        type: "server_tool_use",
        id: "ws_1",
        name: "web_search",
        input: { query: "weather boston" },
      },
      {
        type: "web_search_tool_result",
        tool_use_id: "ws_1",
        content: [
          {
            type: "web_search_result",
            url: "https://example.com/w",
            title: "Weather",
            page_age: null,
            encrypted_content: "",
          },
        ],
      },
      { type: "text", text: "It is sunny." },
    ])
    // A completed server-side search is not a client tool_use stop
    expect(anthropic.stop_reason).toBe("end_turn")
    expect(anthropic.usage.server_tool_use).toEqual({ web_search_requests: 1 })
  })
})
