import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { TalkSchema } from "../../../../src/config/zod-schema.root-support.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { SelectPicker } from "../../components/select-picker.ts";
import { t } from "../../i18n/index.ts";
import {
  CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS,
  createConfigCapabilityHarness,
} from "../../lib/config/config-test-harness.ts";
import * as toasts from "../../lib/toast.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import {
  createIosNativeDeviceSettingsSnapshot,
  createNativeDeviceSettingsSnapshot,
} from "../../test-helpers/native-device-settings.ts";
import { choosePickerValue, updatePickers } from "../../test-helpers/select-picker.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  editTrigger,
  tick,
  triggerInput,
  triggerAlert,
  retryTrigger,
  expectTriggerWrite,
  expectFocused,
} from "./talk-voicewake.test-support.ts";
import {
  createTalkMutationHarness,
  mountTalkPage,
  waitForTalkCatalog,
  mountTalkSettingsRoutes,
  nativeVoice,
  readVoiceOptions,
  realtimeModelPicker,
  realtimeProviderPicker,
  setTalkRealtimeConfig,
  type TalkMutationHarnessOptions,
} from "./talk.test-support.tsx";

const modelPicker = realtimeModelPicker;
const waitCatalogCalls = (request: unknown, count: number) =>
  waitForSolid(() => expect(request).toHaveBeenCalledTimes(count));
const realtimePath = (field: string) => ["talk", "realtime", field];
const settingRows = (page: HTMLElement) => [...page.querySelectorAll<HTMLElement>(".settings-row")];
const rowTitle = (row: HTMLElement) =>
  row.querySelector(".settings-row__title")?.textContent?.trim();

type TriggerReply = { triggers: string[] };
async function voiceWakeFixture(
  write: (index: number) => TriggerReply | Promise<TriggerReply>,
  read: () => string[] = () => ["openclaw"],
) {
  let writes = 0;
  const voiceWakeRequest = vi.fn(async (method: string) =>
    method === "voicewake.get" ? { triggers: read() } : write(++writes),
  );
  const harness = createTalkMutationHarness({ voiceWakeRequest });
  await waitForSolid(() => expect(triggerInput(harness.page)?.value).toBe("openclaw"));
  vi.useFakeTimers();
  return {
    ...harness,
    input: triggerInput(harness.page),
    voiceWakeRequest,
    writes: () => writes,
  };
}

async function selectMutation(
  field: "model" | "provider",
  value: string,
  options: TalkMutationHarnessOptions = {},
) {
  const harness = createTalkMutationHarness(options);
  await waitForSolid(() =>
    expect(
      field === "model"
        ? modelPicker(harness.page)
        : (realtimeProviderPicker(harness.page)?.params.options.find(
            (option) => option.value === value,
          ) ?? null),
    ).not.toBeNull(),
  );
  if (field === "model") {
    harness.page.changeModel(value);
  } else {
    harness.page.changeProvider(value);
  }
  expect(harness.runtimeConfig.patchForm).toHaveBeenCalledWith(realtimePath(field), value);
  return harness.runtimeConfig.removeFormValue;
}

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function readyTalk(options: TalkMutationHarnessOptions = {}) {
  const harness = createTalkMutationHarness(options);
  await waitForSolid(() => expect(modelPicker(harness.page)).not.toBeNull());
  await updatePickers(harness.page);
  return harness;
}
describe("Talk provider autosave", () => {
  it.each([false, true])(
    "saves the selected credential-profile provider without replacing existing entries (existing: %s)",
    async (existing) => {
      const harness = createTalkMutationHarness();
      harness.page.remove();
      const initial = {
        talk: {
          realtime: {
            provider: "litellm",
            model: "gemini-3.8-live",
            transport: "gateway-relay",
            providers: {
              litellm: { baseUrl: "https://proxy.example.test", model: "gemini-3.8-live" },
              ...(existing ? { xai: { speakerVoice: "ara", model: "grok-voice" } } : {}),
            },
          },
        },
      };
      let stored = initial;
      const submissions: unknown[] = [];
      const request = vi.fn(async (method: string, params?: unknown) => {
        if (method === "talk.catalog") {
          return harness.request(method, {});
        }
        if (method === "config.get") {
          return {
            config: stored,
            raw: JSON.stringify(stored),
            hash: "test-hash",
            valid: true,
            issues: [],
          };
        }
        if (method === "config.set") {
          const submitted = JSON.parse((params as { raw: string }).raw) as typeof initial;
          submissions.push(submitted);
          TalkSchema.parse(submitted.talk);
          stored = submitted;
          return { config: stored, hash: "saved-hash" };
        }
        return {};
      });
      const { runtimeConfig } = createConfigCapabilityHarness(
        request as GatewayBrowserClient["request"],
      );
      try {
        await runtimeConfig.ensureLoaded();
        harness.page = mountTalkPage(
          { ...harness.page.context, runtimeConfig },
          runtimeConfig.state.configForm ?? {},
        );
        flush();
        await vi.waitFor(() =>
          expect(
            realtimeProviderPicker(harness.page)?.params.options.some(
              (option) => option.value === "xai",
            ),
          ).toBe(true),
        );
        vi.useFakeTimers();
        harness.page.changeProvider("xai");
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        expect(submissions).toHaveLength(1);
        expect(runtimeConfig.state.configAutoSaveStatus).toBe("saved");
        expect(stored.talk.realtime).toEqual({
          provider: "xai",
          transport: "gateway-relay",
          providers: {
            litellm: initial.talk.realtime.providers.litellm,
            xai: existing ? { speakerVoice: "ara", model: "grok-voice" } : {},
          },
        });
        harness.page.configObject = runtimeConfig.state.configForm ?? {};
        flush();
        expect(
          realtimeProviderPicker(harness.page)?.params.options.some(
            (option) => option.value === "",
          ),
        ).toBe(false);
        expect(() => harness.page.changeProvider(null)).toThrow(
          "Talk provider choice is unavailable",
        );
        await vi.advanceTimersByTimeAsync(CONFIG_FORM_AUTO_SAVE_DEBOUNCE_MS);
        expect(submissions).toHaveLength(1);
        expect(runtimeConfig.state.configForm).toEqual(stored);
      } finally {
        harness.page.remove();
        runtimeConfig.dispose();
      }
    },
  );
});

describe("Talk speaker voice previews", () => {
  it("previews the newly selected draft voice and shows provider failures without breaking the picker", async () => {
    vi.stubGlobal(
      "AudioContext",
      class {
        resume = async () => {};
        close = async () => {};
      },
    );
    const harness = createTalkMutationHarness({
      voicesByModel: { "gpt-realtime-2.1": ["marin", "spruce"] },
    });
    await waitForTalkCatalog(harness.page, harness.request);
    harness.runtimeConfig.patchForm.mockImplementation((_path: unknown, value: unknown) => {
      Object.assign(harness.runtimeConfig.state.configForm.talk.realtime, { speakerVoice: value });
    });
    harness.request.mockImplementation(async (method) => {
      throw new Error(`${method} unavailable`);
    });
    await vi.waitFor(() =>
      expect(harness.page.querySelector('select[aria-label="Speaker voice"]')).not.toBeNull(),
    );
    const voice = harness.page.querySelector<HTMLSelectElement>(
      'select[aria-label="Speaker voice"]',
    );
    expect(voice).not.toBeNull();
    voice!.value = "spruce";
    voice!.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() =>
      expect(harness.request).toHaveBeenCalledWith(
        "talk.voice.preview",
        { provider: "openai", model: "gpt-realtime-2.1", voice: "spruce" },
        { timeoutMs: 25_000 },
      ),
    );
    await vi.waitFor(() =>
      expect(harness.page.textContent).toContain(t("talkPage.voice.previewError")),
    );
    expect(harness.page.querySelector('select[aria-label="Speaker voice"]')).not.toBeNull();
  });
});

it("keeps Reply unchecked and disabled until split mode resolves without saving a preference", async () => {
  const { page: connectedPage, runtimeConfig } = createTalkMutationHarness();
  const page = mountTalkPage(connectedPage.context, {});
  const reply = () => page.querySelector<HTMLInputElement>('[id="local.talkChimeReply"] input');
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  await waitForSolid(() => expect(reply()).toMatchObject({ disabled: true, checked: false }));
  reply()?.click();

  setTalkRealtimeConfig(page, { mode: "stt-tts" });
  await waitForSolid(() => expect(reply()).toMatchObject({ disabled: false, checked: true }));

  setTalkRealtimeConfig(page, { mode: "realtime" });
  await waitForSolid(() => expect(reply()).toMatchObject({ disabled: true, checked: false }));
  expect(setItem).not.toHaveBeenCalled();
  expect(runtimeConfig.patchForm).not.toHaveBeenCalled();
});

it("locks every curated picker while config is saving", async () => {
  const { page } = await readyTalk({ configSaving: true, speakerVoice: "marin" });
  expect(page.querySelectorAll("select").length).toBeGreaterThan(0);
  expect([...page.querySelectorAll("select")].every((select) => select.disabled)).toBe(true);
  expect(modelPicker(page)?.querySelector("button")?.disabled).toBe(true);
  expect(realtimeProviderPicker(page)?.params.disabled).toBe(true);
});

it("commits provider-local model ids without qualifying them", async () => {
  const { page, runtimeConfig } = await readyTalk({
    providerOption: { models: ["gpt-live", "gpt-realtime"] },
  });
  await choosePickerValue(modelPicker(page)!, "gpt-realtime");
  expect(runtimeConfig.patchForm).toHaveBeenCalledWith(realtimePath("model"), "gpt-realtime");
});

it.each([
  ["gpt-live", true],
  [" GPT-LIVE-test-canary ", true],
  ["gpt-liveish", false],
] as const)("renders the GPT-Live hint only for the exact family: %s", async (model, showsHint) => {
  const { page } = await readyTalk({ model });
  expect(page.textContent?.includes(t("talkPage.gptLive.hint"))).toBe(showsHint);
  if (showsHint) {
    const row = settingRows(page).find((entry) =>
      entry.textContent?.includes("Released browser/Gateway-owned WebRTC"),
    );
    expect(row?.textContent).toContain("GPT-Live");
    expect(row?.textContent).toContain("Ready");
    expect(row?.textContent).not.toContain("talkPage.");
  }
});

it.each([
  ["model", "gpt-live-1-codex", "spruce", ["arbor", "spruce"]],
  ["provider", "gpt-live-private-example", null, ["other-voice"]],
] satisfies [string, string, string | null, string[]][])(
  "resolves the %s voice catalog",
  async (kind, model, speakerVoice, voices) => {
    const { page } = await readyTalk({
      model,
      speakerVoice,
      provider: kind === "model" ? "openai" : "other",
      providerOption:
        kind === "model"
          ? { voicesByModel: { [model]: voices } }
          : { id: "other", voices, activeVoices: ["active-only"], modelFamilySettings: undefined },
    });
    expect(readVoiceOptions(page)).toEqual(["", ...voices]);
    if (kind === "provider") {
      expect(page.textContent).not.toContain(t("talkPage.gptLive.hint"));
    }
  },
);

describe("Talk catalog boundaries", () => {
  it("keeps the trigger editor mounted through catalog failure and focus recovery", async () => {
    const initial = createDeferred<TalkCatalogResult>();
    const refresh = createDeferred();
    const { page, request } = createTalkMutationHarness({
      voiceWakeRequest: async () => ({ triggers: ["openclaw"] }),
      catalogRequest: (index, catalog) =>
        index === 1 ? initial.promise : index === 2 ? catalog : refresh.promise.then(() => catalog),
    });
    await waitForSolid(() => expect(triggerInput(page)?.value).toBe("openclaw"));
    const input = triggerInput(page);
    initial.reject(new Error("catalog temporarily unavailable"));
    await waitForSolid(() => expect(page.textContent).toContain(t("talkPage.status.unavailable")));
    expect(page.textContent).toContain("catalog temporarily unavailable");
    expect(page.textContent).not.toContain(t("talkPage.status.unavailableHint"));
    expect(page.querySelector<HTMLInputElement>('input[aria-label="Model"]')?.value).toBe(
      "gpt-realtime-2.1",
    );
    expect(triggerInput(page)).toBe(input);

    window.dispatchEvent(new Event("focus"));
    await waitForSolid(() => expect(modelPicker(page)).not.toBeNull());
    expect(triggerInput(page)).toBe(input);
    expect(request).toHaveBeenCalledTimes(2);

    const picker = modelPicker(page);
    window.dispatchEvent(new Event("focus"));
    await waitCatalogCalls(request, 3);
    expect(modelPicker(page)).toBe(picker);
    expect(triggerInput(page)).toBe(input);
    expect(page.textContent).not.toContain(t("common.loading"));
    refresh.resolve();
    await request.mock.results[2]?.value;
  });

  it("keeps a retired connection's catalog out of provider display and mutation policy", async () => {
    const old = createDeferred();
    const current = createDeferred();
    const { page, request, runtimeConfig, setGatewayConnection } = createTalkMutationHarness({
      defaultModel: "realtime-model",
      transport: "provider-websocket",
      catalogRequest: (index, catalog) =>
        (index === 1 ? old.promise : current.promise).then<TalkCatalogResult>(() => ({
          ...catalog,
          realtime: {
            ...catalog.realtime,
            providers: catalog.realtime.providers.map((provider) =>
              provider.id === "openai"
                ? {
                    ...provider,
                    label: index === 1 ? "Old provider" : "Current provider",
                    transports: index === 1 ? ["webrtc"] : ["provider-websocket"],
                  }
                : provider,
            ),
          },
        })),
    });
    await waitCatalogCalls(request, 1);
    setGatewayConnection(true, "wss://replacement.example.test");
    await waitCatalogCalls(request, 2);
    current.resolve();
    await waitForSolid(() => expect(page.textContent).toContain("Current provider"));
    old.resolve();
    await request.mock.results[0]?.value;
    flush();
    expect(page.textContent).not.toContain("Old provider");
    page.changeProvider("openai");
    expect(runtimeConfig.removeFormValue).not.toHaveBeenCalledWith(realtimePath("transport"));
  });
});

describe("Talk device and voice wake settings", () => {
  it("renders only published iOS voice controls and routes edits to native owners", async () => {
    const snapshot = createIosNativeDeviceSettingsSnapshot();
    snapshot.voice = { supported: true, wakeEnabled: false };
    const nativeDeviceSettings = nativeVoice(snapshot).settings;
    const { page, request } = createTalkMutationHarness({ nativeDeviceSettings });
    await waitForSolid(() => expect(request).toHaveBeenCalled());
    flush();
    const section = [...page.querySelectorAll<HTMLElement>(".settings-section")].find(
      (element) =>
        element.querySelector(".settings-section__heading")?.textContent?.trim() === "This iPhone",
    )!;
    expect(section).toBeDefined();
    const rows = settingRows(section);
    expect(rows.map(rowTitle)).toEqual(["Voice wake"]);
    const next = !rows[0]!.querySelector<HTMLInputElement>(".settings-toggle__input")!.checked;
    rows[0]!.click();
    expect(nativeDeviceSettings.set).toHaveBeenCalledExactlyOnceWith(
      "voice.wakeEnabled",
      next,
      expect.any(Function),
    );
    expect(section.querySelector("select, button")).toBeNull();
  });

  it("describes unavailable trigger words after a clean disconnect", async () => {
    const request = vi.fn(async () => ({ triggers: ["paper comet"] }));
    const { page, setGatewayConnection } = createTalkMutationHarness({ voiceWakeRequest: request });
    await waitForSolid(() => expect(triggerInput(page)?.value).toBe("paper comet"));

    setGatewayConnection(false);
    await waitForSolid(() => {
      const row = page.querySelector('[id="talkPage.triggerWords"]');
      expect(row?.textContent).toContain("Trigger words aren’t available with this connection.");
      expect(row?.querySelector("textarea")).toBeNull();
    });
    expect(request).toHaveBeenCalledExactlyOnceWith("voicewake.get", {});
  });

  it.each(["retry", "replacement"])("isolates trigger reads on %s", async (mode) => {
    const notify = vi.spyOn(toasts, "showToast").mockReturnValue(true);
    const pending = createDeferred<{ triggers: string[] }>();
    const request = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ triggers: ["new trigger"] });
    const { page, setGatewayConnection } = createTalkMutationHarness({ voiceWakeRequest: request });
    await waitForSolid(() => expect(page.querySelector(".model-picker")).not.toBeNull());
    expect(triggerInput(page)).toMatchObject({ rows: 4, value: "", disabled: true });
    expect(triggerInput(page).getAttribute("aria-busy")).toBe("true");
    if (mode === "retry") {
      pending.reject(new TypeError("Cannot read properties of undefined"));
      await waitForSolid(() =>
        expect(triggerAlert(page)?.textContent).toBe(
          `${t("configPage.deviceTalk.triggerWordsLoadFailed")}${t("common.retry")}`,
        ),
      );
      expect(page.querySelector(".settings-group [role='alert']")).toBeNull();
      retryTrigger(page);
    } else {
      setGatewayConnection(false);
      setGatewayConnection(true, "wss://replacement-gateway.example.test");
      pending.reject(new Error("retired Gateway read"));
    }
    await waitForSolid(() => expect(triggerInput(page)?.value).toBe("new trigger"));
    expect(triggerInput(page).disabled).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([method]) => method === "voicewake.get")).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(triggerAlert(page)).toBeNull();
  });

  it("coalesces a pending trigger read retry and allows another after failure", async () => {
    const retryRead = createDeferred<TriggerReply>();
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("initial read failed"))
      .mockReturnValueOnce(retryRead.promise)
      .mockResolvedValue({ triggers: ["paper comet"] });
    const { page } = createTalkMutationHarness({ voiceWakeRequest: request });
    const retryButton = () => triggerAlert(page)?.querySelector<HTMLButtonElement>("button");
    const retry = await waitForSolid(() => {
      const button = retryButton();
      expect(button).toBeInstanceOf(HTMLButtonElement);
      return button!;
    });
    retry.focus();
    retry.click();
    retry.click();
    expect(request.mock.calls).toEqual([
      ["voicewake.get", {}],
      ["voicewake.get", {}],
    ]);
    await waitForSolid(() => {
      expect(retryButton()).toBe(retry);
      expect(retry.textContent).toBe(t("common.retry"));
      expect(retry.getAttribute("aria-busy")).toBe("true");
      expect(retry.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(retry);
    });
    retryRead.reject(new GatewayRequestError({ code: "UNAVAILABLE", message: "Try later" }));
    await waitForSolid(() => {
      expect(triggerAlert(page)?.textContent).toContain("Try later");
      expect(retryButton()?.hasAttribute("aria-busy")).toBe(false);
    });
    retryTrigger(page);
    await waitForSolid(() => expect(triggerInput(page)?.value).toBe("paper comet"));
    expect(triggerAlert(page)).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith("voicewake.get", {});
  });

  it.each(["success", "failure"])("ignores a retired Gateway's read retry %s", async (outcome) => {
    const retired = createDeferred<TriggerReply>();
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("initial read failed"))
      .mockReturnValueOnce(retired.promise)
      .mockResolvedValueOnce({ triggers: ["replacement gateway phrase"] });
    const { page, setGatewayConnection } = createTalkMutationHarness({ voiceWakeRequest: request });
    await waitForSolid(() => expect(triggerAlert(page)?.querySelector("button")).toBeTruthy());
    retryTrigger(page);
    await waitForSolid(() =>
      expect(triggerAlert(page)?.querySelector("button")?.getAttribute("aria-busy")).toBe("true"),
    );

    setGatewayConnection(true, "wss://replacement-gateway.example.test");
    await waitForSolid(() => expect(triggerInput(page)?.value).toBe("replacement gateway phrase"));
    if (outcome === "failure") {
      retired.reject(new Error("retired Gateway read failed"));
    } else {
      retired.resolve({ triggers: ["retired gateway phrase"] });
    }
    vi.useFakeTimers();
    await tick();
    expect(triggerInput(page)?.value).toBe("replacement gateway phrase");
    expect(triggerAlert(page)).toBeNull();
    expect(request.mock.calls).toEqual([
      ["voicewake.get", {}],
      ["voicewake.get", {}],
      ["voicewake.get", {}],
    ]);
  });

  it("redacts the Gateway's reason when trigger words fail to load", async () => {
    const voiceWakeRequest = vi.fn(async () => {
      throw new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Access denied. Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk",
      });
    });
    const { page } = createTalkMutationHarness({ voiceWakeRequest });
    await waitForSolid(() =>
      expect(triggerAlert(page)?.textContent).toBe(
        `Couldn’t load trigger words. Try again. Access denied. Authorization: [redacted]${t("common.retry")}`,
      ),
    );
  });

  it("redacts the Gateway's reason when trigger words fail to save", async () => {
    const notify = vi.spyOn(toasts, "showToast").mockReturnValue(true);
    const { page, input, voiceWakeRequest } = await voiceWakeFixture(() => {
      throw new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Access denied. Authorization: Basic dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk",
      });
    });
    editTrigger(input, "hello");
    await tick(400);
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      severity: "error",
      message: "Couldn’t save trigger words. Try again. Access denied. Authorization: [redacted]",
    });
    expect(triggerAlert(page)?.textContent).toContain("Access denied. Authorization: [redacted]");
    expect(input.value).toBe("hello");
    await tick(10_000);
    expect(voiceWakeRequest.mock.calls.map(([method]) => method)).toEqual([
      "voicewake.get",
      "voicewake.set",
    ]);
    expect(notify).toHaveBeenCalledOnce();
  });

  it("retains an unconfirmed trigger edit and recovers through ordinary typing", async () => {
    const notify = vi.spyOn(toasts, "showToast").mockReturnValue(true);
    const { page, input, voiceWakeRequest } = await voiceWakeFixture((index) => {
      if (index === 1) {
        throw new Error("gateway request timed out");
      }
      return { triggers: ["new phrase"] };
    });
    input.focus();
    editTrigger(input, "hello");
    await tick(400);
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      severity: "error",
      message:
        "OpenClaw couldn’t confirm the save, but your trigger word edits are still here. Edit the trigger words to save again.",
    });
    expect(triggerAlert(page)?.textContent).toContain(
      t("configPage.deviceTalk.triggerWordsSaveFailed"),
    );
    expect(input.value).toBe("hello");
    expect(input.disabled).toBe(false);
    await tick(10_000);
    expect(voiceWakeRequest.mock.calls.map(([method]) => method)).toEqual([
      "voicewake.get",
      "voicewake.set",
    ]);
    expect(notify).toHaveBeenCalledOnce();
    editTrigger(input, "new phrase");
    await tick(399);
    expect(voiceWakeRequest).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(voiceWakeRequest).toHaveBeenCalledTimes(3);
    expectTriggerWrite(voiceWakeRequest, "new phrase");
    expect(triggerAlert(page)).toBeNull();
    expect(page.querySelector(".settings-row__value[role='status']")?.textContent).toBe("Saved");
    expect(triggerInput(page)).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it("keeps trigger typing focused across an older failure while serializing saves", async () => {
    const first = createDeferred<{ triggers: string[] }>();
    const second = createDeferred<{ triggers: string[] }>();
    const { page, input, writes, voiceWakeRequest } = await voiceWakeFixture((index) =>
      index === 1 ? first.promise : second.promise,
    );
    input.focus();
    editTrigger(input, "first phrase");
    await tick(400);
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    editTrigger(input, "second phrase");
    await vi.advanceTimersByTimeAsync(400);
    expect(writes()).toBe(1);
    first.reject(new Error("Older edit failed"));
    await tick();
    expectFocused(input, "second phrase");
    expect(triggerAlert(page)).toBeNull();
    expect(page.querySelector(".settings-row__value[role='status']")?.textContent).toBe("Saving…");
    expectTriggerWrite(voiceWakeRequest, "second phrase");
    second.resolve({ triggers: ["second phrase"] });
    await tick();
    expect(input.value).toBe("second phrase");
    expect(page.querySelector(".settings-row__value[role='status']")?.textContent).toBe("Saved");
  });

  it("leaves Talk while a trigger write is unresolved", async () => {
    const pending = createDeferred<{ triggers: string[] }>();
    const voiceWakeRequest = vi.fn(async (method: string) =>
      method === "voicewake.get" ? { triggers: ["openclaw"] } : pending.promise,
    );
    const { page } = createTalkMutationHarness({ voiceWakeRequest });
    page.remove();
    const sendNotification = vi.fn(async () => undefined);
    const context: ApplicationContext = {
      ...page.context,
      nativeNotifications: {
        snapshot: { permission: "granted", test: null },
        subscribe: () => () => {},
        requestPermission: vi.fn(),
        sendTest: sendNotification,
        backgroundSessionCompleted: vi.fn(),
        dispose: vi.fn(),
      },
    };
    const view = await mountTalkSettingsRoutes(context);
    await waitForSolid(() =>
      expect(view.container.querySelector("textarea")?.value).toBe("openclaw"),
    );
    const configHost = view.container.querySelector("openclaw-config-page");
    const expectNotificationsBody = () => {
      const bodies = view.container.querySelectorAll(
        "#settings-communications-notifications .settings-group",
      );
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.textContent).toContain(t("configView.notifications.sendTest"));
      expect(view.container.querySelector("openclaw-config-page")).toBe(configHost);
      return bodies[0]!;
    };
    vi.useFakeTimers();
    const input = view.container.querySelector("textarea")!;
    editTrigger(input, "new phrase");
    await vi.advanceTimersByTimeAsync(400);
    expectTriggerWrite(voiceWakeRequest, "new phrase");

    await view.navigate("notifications");
    await vi.advanceTimersByTimeAsync(0);
    expect(view.container.querySelector("h1")?.textContent).toBe("Notifications");
    const notificationsBody = await waitForSolid(expectNotificationsBody);
    const expectDeparted = () => {
      expect(view.container.querySelector("openclaw-talk-settings, textarea")).toBeNull();
      expect(input.isConnected).toBe(false);
    };
    expectDeparted();
    const send = notificationsBody!.querySelector<HTMLButtonElement>("button")!;
    send.click();
    await waitForSolid(() => expect(sendNotification).toHaveBeenCalledOnce());

    pending.resolve({ triggers: ["new phrase"] });
    await vi.advanceTimersByTimeAsync(0);
    await waitForSolid(() => expect(expectNotificationsBody()).toBe(notificationsBody));
    expectDeparted();
  });

  it.each(["latest phrase", "first phrase"])(
    "flushes the latest queued trigger draft on navigation: %s",
    async (latest) => {
      const first = createDeferred<{ triggers: string[] }>();
      const { page, input, voiceWakeRequest, writes } = await voiceWakeFixture((index) =>
        index === 1 ? first.promise : { triggers: [latest] },
      );
      for (const text of ["first phrase", "intermediate phrase"]) {
        editTrigger(input, text);
        await vi.advanceTimersByTimeAsync(400);
      }
      expect(writes()).toBe(1);
      editTrigger(input, latest);
      page.remove();
      first.resolve({ triggers: ["first phrase"] });
      await vi.advanceTimersByTimeAsync(400);
      expectTriggerWrite(voiceWakeRequest, latest);
      expect(writes()).toBe(latest === "first phrase" ? 1 : 2);
    },
  );

  it.each(["debounce", "in-flight"])(
    "preserves the unsaved trigger draft across a same-Gateway %s disconnect",
    async (timing) => {
      const notify = vi.spyOn(toasts, "showToast").mockReturnValue(true);
      const interrupted = createDeferred<{ triggers: string[] }>();
      const { page, input, voiceWakeRequest, setGatewayConnection } = await voiceWakeFixture(
        (index) =>
          timing === "in-flight" && index === 1
            ? interrupted.promise
            : { triggers: ["hello computer"] },
      );
      editTrigger(input, "hello computer");
      await vi.advanceTimersByTimeAsync(timing === "in-flight" ? 400 : 100);
      setGatewayConnection(false);
      await tick();
      expect(triggerInput(page)?.value).toBe("hello computer");
      expect(triggerAlert(page)?.textContent).toContain(
        t(
          timing === "in-flight"
            ? "configPage.deviceTalk.triggerWordsSaveFailed"
            : "configPage.deviceTalk.triggerWordsDisconnected",
        ),
      );
      expect(triggerAlert(page)?.querySelector("button")?.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(400);
      expect(voiceWakeRequest).toHaveBeenCalledTimes(timing === "in-flight" ? 2 : 1);
      setGatewayConnection(true);
      await tick(400);
      expect(triggerInput(page)?.value).toBe("hello computer");
      expect(voiceWakeRequest).toHaveBeenCalledTimes(timing === "in-flight" ? 2 : 1);
      editTrigger(triggerInput(page), "hello computer again");
      await tick(400);
      expect(voiceWakeRequest).toHaveBeenCalledTimes(timing === "in-flight" ? 3 : 2);
      expectTriggerWrite(voiceWakeRequest, "hello computer again");
      expect(triggerAlert(page)).toBeNull();
      expect(triggerInput(page)?.value).toBe("hello computer");
      if (timing === "in-flight") {
        interrupted.reject(new Error("Retired connection closed"));
        await vi.advanceTimersByTimeAsync(0);
        expect(triggerAlert(page)).toBeNull();
      }
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "restores an offline trigger draft after reopening Talk only for its Gateway (switch: %s)",
    async (switchGateway) => {
      let gatewayWords = ["openclaw"];
      const { page, input, voiceWakeRequest, setGatewayConnection } = await voiceWakeFixture(
        () => ({ triggers: ["retained phrase"] }),
        () => gatewayWords,
      );
      editTrigger(input, "initial phrase");
      setGatewayConnection(false);
      flush();
      editTrigger(input, "retained phrase");
      await vi.advanceTimersByTimeAsync(400);
      page.remove();
      gatewayWords = ["other gateway phrase"];
      setGatewayConnection(true, switchGateway ? "wss://other-gateway.example.test" : undefined);
      const reopened = mountTalkPage(page.context, page.configObject);
      await tick();
      expect(triggerInput(reopened)?.value).toBe(
        switchGateway ? "other gateway phrase" : "retained phrase",
      );
      if (switchGateway) {
        expect(triggerAlert(reopened)).toBeNull();
        expect(voiceWakeRequest).toHaveBeenCalledTimes(2);
      } else {
        expect(triggerAlert(reopened)?.textContent).toContain(
          t("configPage.deviceTalk.triggerWordsDisconnected"),
        );
        expect(triggerAlert(reopened)?.querySelector("button")?.disabled).toBe(false);
        retryTrigger(reopened);
        await tick();
        expectTriggerWrite(voiceWakeRequest, "retained phrase");
        expect(triggerAlert(reopened)).toBeNull();
      }
    },
  );

  it("routes device voice changes to native owners and excludes the primary language from additions", async () => {
    const snapshot = createNativeDeviceSettingsSnapshot();
    snapshot.voice.supported = false;
    snapshot.voice.locale.additional = ["de-DE"];
    const { settings: nativeDeviceSettings, publish: publishSnapshot } = nativeVoice(snapshot);
    nativeDeviceSettings.set.mockImplementation(async (_key, _value, settle) => {
      settle?.();
    });
    const { page, request } = createTalkMutationHarness({ nativeDeviceSettings });
    await waitForSolid(() => expect(request).toHaveBeenCalled());
    flush();
    const rows = settingRows(page);
    const row = (title: string) => rows.find((element) => rowTitle(element) === title)!;
    const expectWakeDisabled = (disabled: boolean) =>
      expect(
        row("Voice wake").querySelector(".settings-toggle__input")?.hasAttribute("disabled"),
      ).toBe(disabled);
    expect(page.textContent).toContain("This Mac");
    expectWakeDisabled(true);
    expect(row("Voice wake").textContent).toContain("macOS 26");
    row("Voice wake").click();
    expect(nativeDeviceSettings.set).not.toHaveBeenCalled();
    row("Hold Right Option to talk").click();
    expect(nativeDeviceSettings.set).toHaveBeenCalledWith(
      "voice.pushToTalkEnabled",
      false,
      expect.any(Function),
    );
    const microphone = row("Microphone").querySelector("select")!;
    microphone.value = "builtin";
    microphone.dispatchEvent(new Event("change"));
    expect(nativeDeviceSettings.set).toHaveBeenCalledWith(
      "voice.microphone",
      "builtin",
      expect.any(Function),
    );
    expect(
      [...row("Additional languages").querySelectorAll("option")].map((option) => option.value),
    ).toEqual([""]);
    const primary = row("Primary language").querySelector("select")!;
    primary.value = "de-DE";
    primary.dispatchEvent(new Event("change"));
    expect(nativeDeviceSettings.set).toHaveBeenCalledWith(
      "voice.locale.additional",
      [],
      expect.any(Function),
    );
    expect(nativeDeviceSettings.set).toHaveBeenCalledWith(
      "voice.locale.primary",
      "de-DE",
      expect.any(Function),
    );
    row("Test microphone…").querySelector("button")?.click();
    expect(nativeDeviceSettings.openPanel).toHaveBeenCalledWith("microphone-test");
    snapshot.voice.wakeEnabled = true;
    publishSnapshot();
    await waitForSolid(() => expectWakeDisabled(false));
    row("Voice wake").click();
    expect(nativeDeviceSettings.set).toHaveBeenCalledWith(
      "voice.wakeEnabled",
      false,
      expect.any(Function),
    );
    snapshot.voice.wakeEnabled = false;
    publishSnapshot();
    await waitForSolid(() => expectWakeDisabled(true));
    snapshot.voice.supported = true;
    publishSnapshot();
    await waitForSolid(() => expectWakeDisabled(false));
  });
});

describe("Talk settings page revamp", () => {
  it("shows the Gateway's route under Provider only when the catalog reports one", async () => {
    const withRoute = await readyTalk({
      providerOption: { authRoute: "chatgpt-sign-in" },
      model: null,
      defaultModel: "gpt-live-1-codex",
    });
    await waitForSolid(() =>
      expect(withRoute.page.textContent).toContain(
        `${t("talkPage.provider.routeSignIn")} · gpt-live-1-codex`,
      ),
    );
    cleanupSolid();
    document.body.replaceChildren();
    const withoutRoute = await readyTalk();
    expect(withoutRoute.page.textContent).not.toContain(t("talkPage.provider.routeSignIn"));
    expect(withoutRoute.page.textContent).not.toContain(t("talkPage.provider.routeApiKey"));
  });

  it.each([
    { ready: true, activeProvider: "openai" },
    { ready: true, activeProvider: undefined },
    { ready: false, activeProvider: undefined },
  ])(
    "reports the effective voice-note route in the writable picker ($ready, $activeProvider)",
    async ({ ready, activeProvider }) => {
      const { page } = await readyTalk({
        schema: {
          properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
        },
        catalogRequest: (_, catalog) => ({
          ...catalog,
          transcription: {
            source: "media-understanding",
            ready,
            activeProvider,
            providers: [],
          },
        }),
      });
      for (const provider of ["", "media-understanding"]) {
        page.configObject = {
          talk: { realtime: { mode: "stt-tts" }, transcription: { provider } },
          tools: { media: { audio: { preferredModel: "openrouter/whisper" } } },
        };
        flush();
        await waitForSolid(() => {
          const picker = [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find(
            (row) => row.params.options.some((item) => item.value === "media-understanding"),
          );
          expect(picker?.params.options[0]).toMatchObject({
            value: provider,
            description: ready
              ? activeProvider
                ? t("talkPage.transcription.talkUses", { provider: "OpenAI" })
                : t("talkPage.transcription.readyWithoutProvider")
              : t("talkPage.transcription.voiceNotesNotReady"),
          });
        });
      }
    },
  );

  it("keeps Default neutral after clearing a saved voice-note override and retries missing setup details", async () => {
    const snapshot = {
      hash: "media",
      config: { talk: { transcription: { provider: "media-understanding" } } },
    };
    const options: TalkMutationHarnessOptions = {
      configSnapshot: snapshot,
      modelAuthStatus: { ts: 1, providers: [] },
      schema: {
        properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
      },
      catalogRequest: (_, catalog) => ({
        ...catalog,
        transcription: {
          source: "media-understanding",
          ready: true,
          activeProvider: "openai",
          keyOwnerAgentId: "main",
          providers: [],
          streamingProviders: [
            { id: "deepgram", label: "Deepgram", configured: false, authRoute: "api-key" },
          ],
        },
      }),
    };
    const { page } = await readyTalk(options);
    const select = (provider: string) => {
      page.configObject = { talk: { realtime: { mode: "stt-tts" }, transcription: { provider } } };
      flush();
    };
    const picker = () =>
      [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find((row) =>
        row.params.options.some((item) => item.value === "media-understanding"),
      );
    select("");
    expect(picker()?.params.options[0]?.description).toBe(
      t("talkPage.transcription.automaticHint"),
    );
    select("deepgram");
    await waitForSolid(() =>
      expect(picker()?.params.options[0]?.description).toBe(
        t("talkPage.transcription.setupFailed"),
      ),
    );
    options.modelAuthStatus = {
      ts: 2,
      providers: [],
      providerCapabilities: [
        { provider: "deepgram", quickApiKeySetup: true, apiKeySupported: true },
      ],
    };
    picker()?.closest(".settings-row")?.querySelector<HTMLButtonElement>("button.btn")?.click();
    await waitForSolid(() =>
      expect(picker()?.params.options[0]?.description).toBe(t("talkPage.transcription.checkKey")),
    );
  });

  it.each(["deepgram", undefined])(
    "explains unavailable automatic dictation (%s)",
    async (activeProvider) => {
      const navigate = vi.fn();
      const { page } = await readyTalk({
        navigate,
        schema: {
          properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
        },
        modelAuthStatus: {
          ts: 1,
          providers: [],
          providerCapabilities: [
            { provider: "deepgram", apiKeySupported: true, quickApiKeySetup: true },
          ],
        },
        catalogRequest: (_, catalog) => ({
          ...catalog,
          transcription: {
            source: activeProvider ? "streaming" : "streaming-auto",
            keyOwnerAgentId: "main",
            ready: false,
            activeProvider,
            providers: [
              { id: "deepgram", label: "Deepgram", configured: false, authRoute: "api-key" },
            ],
          },
        }),
      });
      page.configObject = { talk: { realtime: { mode: "stt-tts" } } };
      flush();
      const picker = [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find(
        (row) => row.params.options.some((item) => item.value === "media-understanding"),
      );
      expect(picker?.params.options[0]).toMatchObject({
        value: "",
        description: activeProvider
          ? t("talkPage.transcription.inheritedNotReady", {
              provider: "Deepgram",
              guidance: t("talkPage.transcription.checkKey"),
            })
          : t("talkPage.transcription.noneReady"),
      });
      if (activeProvider) {
        picker?.closest(".settings-row")?.querySelector<HTMLButtonElement>("button.btn")?.click();
        expect(navigate).toHaveBeenCalledWith("model-providers", {
          search: "?provider=deepgram&connect=1",
        });
      }
    },
  );

  it("shows the Gateway-resolved Talk provider when its alias is also a provider ID", async () => {
    const config = {
      talk: { realtime: { mode: "stt-tts" }, transcription: { provider: "shared-transcription" } },
    };
    const snapshot = { hash: "collision", config };
    const { page, runtimeConfig } = await readyTalk({
      configSnapshot: snapshot,
      schema: {
        properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
      },
      catalogRequest: (_, catalog) => ({
        ...catalog,
        transcription: {
          source: "talk",
          activeProvider: "transcription-alias",
          ready: true,
          providers: [
            { id: "shared-transcription", label: "Direct", configured: false, local: false },
            {
              id: "transcription-alias",
              aliases: ["shared-transcription"],
              label: "Alias",
              configured: true,
              local: true,
            },
          ],
        },
      }),
    });
    page.configObject = config;
    flush();
    const picker = () =>
      [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find((row) =>
        row.params.options.some((item) => item.value === "media-understanding"),
      );
    await waitForSolid(() =>
      expect(picker()?.params.options[0]).toMatchObject({
        value: "transcription-alias",
        badgeText: t("talkPage.revamp.groupLocal"),
        description: t("talkPage.status.ready"),
      }),
    );
    page.configObject = {
      talk: { ...config.talk, transcription: { provider: "media-understanding" } },
    };
    flush();
    picker()?.params.onChange("transcription-alias");
    expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
      ["talk", "transcription", "provider"],
      "shared-transcription",
    );
  });

  it("offers the Talk transcription provider only when the Gateway schema has the key", async () => {
    const stt = (page: HTMLElement) =>
      [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find((picker) =>
        picker.params.options.some((option) => option.value === "media-understanding"),
      );
    const schema = {
      properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
    };
    const navigate = vi.fn();
    const snapshot = {
      hash: "alias",
      config: { talk: { transcription: { provider: "KEY-ALIAS" } } },
    };
    const { page, runtimeConfig } = await readyTalk({
      configSnapshot: snapshot,
      schema,
      navigate,
      modelAuthStatus: {
        ts: 1,
        providers: [],
        providerCapabilities: [
          {
            provider: "keyed",
            apiKeySupported: true,
            quickApiKeySetup: true,
            loginOptions: [{ id: "oauth" }],
          },
          { provider: "no-editor", apiKeySupported: true, quickApiKeySetup: false },
          { provider: "signin", apiKeySupported: false, loginOptions: [{ id: "oauth" }] },
        ],
      },
      catalogRequest: (_, catalog) => ({
        ...catalog,
        transcription: {
          ready: true,
          activeProvider: "deepgram",
          keyOwnerAgentId: "ops",
          providers: [
            { id: "acme", label: "Acme", local: true, configured: false },
            { id: "other", label: "Other", configured: true },
            {
              id: "deepgram",
              label: "Deepgram",
              aliases: ["deepgram-realtime"],
              selectionId: "deepgram-realtime",
              local: false,
              configured: true,
            },
            {
              id: "keyed",
              aliases: ["key-alias"],
              label: "Keyed",
              apiKeyRequired: true,
              configured: false,
            },
            { id: "no-editor", label: "No Editor", authRoute: "api-key", configured: false },
            { id: "signin", label: "Sign in", configured: false },
          ],
        },
      }),
    });
    const select = (provider: string) => {
      page.configObject = {
        talk: { agentId: "writer", realtime: { mode: "stt-tts" }, transcription: { provider } },
      };
      flush();
    };
    select("acme");
    await waitForSolid(() => expect(stt(page)).toBeDefined());
    expect(stt(page)?.params.groupBy).toBeUndefined();
    expect(stt(page)?.params.options).toMatchObject([
      {
        value: "acme",
        badgeText: t("talkPage.revamp.groupLocal"),
        description: t("talkPage.transcription.localSetup"),
      },
      {
        value: "deepgram",
        badgeText: t("talkPage.revamp.groupCloud"),
        description: t("talkPage.status.ready"),
      },
      { value: "" },
      { value: "media-understanding", label: t("talkPage.transcription.useVoiceNotes") },
      { value: "other", description: t("talkPage.transcription.untested") },
      { value: "keyed", description: t("talkPage.transcription.checkKey") },
      { value: "no-editor", description: t("talkPage.transcription.checkEnvironment") },
      { value: "signin", description: t("talkPage.transcription.checkAuth") },
    ]);
    const setup = () =>
      stt(page)?.closest(".settings-row")?.querySelector<HTMLButtonElement>("button.btn");
    expect(navigate).not.toHaveBeenCalled();
    setup()?.click();
    expect(navigate).toHaveBeenCalledWith("plugin-settings");
    select("no-editor");
    expect(setup()).toBeNull();
    select("signin");
    setup()?.click();
    expect(navigate).toHaveBeenCalledWith("model-providers", {
      search: "?provider=signin&connect=1",
    });
    select("KEY-ALIAS");
    expect(stt(page)?.params.value).toBe("keyed");
    stt(page)?.params.onChange("keyed");
    expect(runtimeConfig.patchForm).not.toHaveBeenCalled();
    setup()?.click();
    expect(navigate).toHaveBeenCalledWith("model-providers", {
      search: "?provider=keyed&connect=1",
    });
    expect(page.context.settingsAgentSelection.set).toHaveBeenCalledWith("ops");
    select("acme");
    stt(page)?.params.onChange("keyed");
    expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
      ["talk", "transcription", "provider"],
      "KEY-ALIAS",
    );
    select("");
    expect(stt(page)?.params.options[0]?.description).toBe(
      t("talkPage.transcription.automaticHint"),
    );
    stt(page)?.params.onChange("deepgram");
    expect(runtimeConfig.patchForm).toHaveBeenLastCalledWith(
      ["talk", "transcription", "provider"],
      "deepgram-realtime",
    );
    select("missing");
    expect(stt(page)?.params.options[0]).toMatchObject({
      value: "missing",
      label: "missing",
      description: t("talkPage.transcription.unavailableProvider"),
    });
    cleanupSolid();
    document.body.replaceChildren();
    const old = await readyTalk();
    old.page.configObject = { talk: { realtime: { mode: "stt-tts" } } };
    flush();
    expect(stt(old.page)).toBeUndefined();
  });

  it("keeps Voice notes in Live, and moves Talk's own listening rows to the collapsed card", async () => {
    const schema = {
      properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
    };
    const { page } = await readyTalk({ schema });
    const rowsIn = (root: ParentNode) =>
      [...root.querySelectorAll(".settings-row__title")].map((row) => row.textContent);
    const open = () =>
      [...page.querySelectorAll("details")].filter(
        (d) => d.querySelector("summary")?.textContent === t("talkPage.revamp.split"),
      );
    const outside = () => {
      const copy = page.cloneNode(true) as HTMLElement;
      copy.querySelectorAll("details").forEach((d) => d.remove());
      return rowsIn(copy);
    };
    await waitForSolid(() =>
      expect(outside()).toContain(t("talkPage.transcription.voiceNotesTitle")),
    );
    expect(open()).toHaveLength(1);
    expect(rowsIn(open()[0]!)).toContain(t("talkPage.revamp.speechLocale"));
    expect(outside()).not.toContain(t("talkPage.revamp.speechLocale"));
    page.configObject = { talk: { realtime: { mode: "stt-tts" } } };
    await waitForSolid(() => expect(outside()).toContain(t("talkPage.revamp.speechLocale")));
    expect(outside()).toContain(t("talkPage.transcription.voiceNotesTitle"));
    const live = [...page.querySelectorAll("details")].find(
      (d) => d.querySelector("summary")?.textContent === t("talkPage.voiceSection.title"),
    );
    expect(live).toBeDefined();
    expect(rowsIn(live!)).not.toContain(t("talkPage.transcription.voiceNotesTitle"));
  });

  it("shows readiness in the mode card and lists configured agents with the default named", async () => {
    const { page } = await readyTalk();
    const modeCard = () =>
      [...page.querySelectorAll("section.settings-section")].find(
        (section) => section.querySelector("h2")?.textContent === t("talkPage.revamp.modeSection"),
      );
    await waitForSolid(() =>
      expect(modeCard()?.textContent).toContain(t("talkPage.revamp.hearingVoice")),
    );
    expect(modeCard()?.textContent).toContain(t("talkPage.status.ready"));
    expect(
      [...page.querySelectorAll(".settings-row__title")].map((row) => row.textContent),
    ).not.toContain("Status");
    page.configObject = { talk: { realtime: { mode: "stt-tts" } } };
    await waitForSolid(() =>
      expect(modeCard()?.textContent).toContain(t("talkPage.transcription.title")),
    );
    expect(modeCard()?.textContent).toContain(t("talkPage.revamp.voice"));
    const agent = [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find(
      (picker) => picker.params.label === t("talkPage.revamp.agent"),
    );
    expect(agent?.params.options.map((option) => option.label)).toEqual([
      t("talkPage.revamp.agentDefault", { agent: "Main" }),
      "Main",
      "Helper",
    ]);
  });

  it("keeps streaming choices on the media path and writes or clears the Talk provider", async () => {
    const schema = {
      properties: { talk: { properties: { transcription: { properties: { provider: {} } } } } },
    };
    const { page, runtimeConfig } = await readyTalk({
      modelAuthStatus: { ts: 1, providers: [], providerCapabilities: [] },
      schema,
      catalogRequest: (_index, catalog) => ({
        ...catalog,
        transcription: {
          source: "media-understanding",
          ready: true,
          activeProvider: "openai",
          providers: [{ id: "openai", label: "OpenAI file", configured: true }],
          streamingProviders: [{ id: "openai", label: "OpenAI streaming", configured: false }],
        },
      }),
    });
    page.configObject = { talk: { realtime: { mode: "stt-tts" } } };
    const picker = () =>
      [...page.querySelectorAll<SelectPicker>("openclaw-select-picker")].find((candidate) =>
        candidate.params.options.some((option) => option.value === "media-understanding"),
      );
    await waitForSolid(() => expect(picker()).toBeDefined());
    expect(picker()!.params.options.find((option) => option.value === "openai")).toMatchObject({
      label: "OpenAI streaming",
      description: t("talkPage.transcription.checkSetup"),
    });
    picker()!.params.onChange("media-understanding");
    expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
      ["talk", "transcription", "provider"],
      "media-understanding",
    );
    picker()!.params.onChange("");
    expect(runtimeConfig.removeFormValue).toHaveBeenCalledWith([
      "talk",
      "transcription",
      "provider",
    ]);
  });

  it("keeps Model and Speaker voice editable when the catalog cannot list them", async () => {
    const unlisted = createTalkMutationHarness({ provider: "acme-voice", model: "acme-1" });
    const input = (label: string) =>
      unlisted.page.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    await waitForSolid(() => expect(input("Model")?.value).toBe("acme-1"));
    input("Model")!.value = "acme-2";
    input("Model")!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(unlisted.runtimeConfig.patchForm).toHaveBeenCalledWith(
      ["talk", "realtime", "model"],
      "acme-2",
    );
    input("Speaker voice")!.value = "river";
    input("Speaker voice")!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(unlisted.runtimeConfig.patchForm).toHaveBeenCalledWith(
      ["talk", "realtime", "speakerVoice"],
      "river",
    );
  });

  it("offers an unlisted model through the picker's custom entry", async () => {
    const { page, runtimeConfig } = await readyTalk();
    await waitForSolid(() => expect(realtimeModelPicker(page)).not.toBeNull());
    expect(realtimeModelPicker(page)?.params.options.map((option) => option.label)).toContain(
      t("talkPage.model.custom"),
    );
    realtimeModelPicker(page)!.params.onChange("brand-new-model");
    expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
      ["talk", "realtime", "model"],
      "brand-new-model",
    );
  });

  it.each(["realtime", "stt-tts", "transcription"] as const)(
    "preserves the supported saved mode %s and keeps every mode selectable",
    async (savedMode) => {
      const { page, runtimeConfig } = await readyTalk();
      page.configObject = { talk: { realtime: { mode: savedMode } } };
      const mode = () =>
        [...page.querySelectorAll("select")].find(
          (select) => select.getAttribute("aria-label") === t("talkPage.revamp.mode"),
        )!;
      await waitForSolid(() => expect(mode().value).toBe(savedMode));
      expect([...mode().options].map((option) => option.value)).toEqual([
        "realtime",
        "stt-tts",
        "transcription",
      ]);
      expect(runtimeConfig.patchForm).not.toHaveBeenCalled();
      const nextMode = savedMode === "stt-tts" ? "transcription" : "stt-tts";
      mode().value = nextMode;
      mode().dispatchEvent(new Event("change", { bubbles: true }));
      expect(runtimeConfig.patchForm).toHaveBeenCalledWith(["talk", "realtime", "mode"], nextMode);
    },
  );

  it("shows the general text-to-speech route when no Talk speech provider is chosen", async () => {
    const { page } = await readyTalk({
      catalogRequest: (_index, catalog) => ({ ...catalog, speech: { providers: [] } }),
    });
    page.configObject = { talk: { realtime: { mode: "stt-tts" } } };
    await waitForSolid(() =>
      expect(page.textContent).toContain(t("talkPage.revamp.generalSpeech")),
    );
    expect(page.textContent).not.toContain(
      `${t("talkPage.revamp.voice")}${t("talkPage.status.notReady")}`,
    );
  });

  it("shows saved booleans as On or Off, not Default", async () => {
    const { page } = await readyTalk();
    page.configObject = {
      talk: { realtime: { mode: "stt-tts" }, interruptOnSpeech: false, consultFastMode: true },
    };
    const interrupt = () =>
      [...page.querySelectorAll("select")].find(
        (select) => select.getAttribute("aria-label") === t("talkPage.revamp.interrupt"),
      );
    await waitForSolid(() => expect(interrupt()?.value).toBe("false"));
  });

  it("keeps line breaks in realtime instructions", async () => {
    const { page, runtimeConfig } = await readyTalk();
    page.configObject = {
      talk: { realtime: { mode: "realtime", instructions: "Answer briefly.\nUse Spanish." } },
    };
    const instructions = () =>
      page.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${t("talkPage.revamp.instructions")}"]`,
      );
    await waitForSolid(() => expect(instructions()?.value).toBe("Answer briefly.\nUse Spanish."));
    const editor = instructions()!;
    editor.value = "Answer briefly.\nUse French.";
    editor.dispatchEvent(new Event("change", { bubbles: true }));
    expect(runtimeConfig.patchForm).toHaveBeenCalledWith(
      realtimePath("instructions"),
      "Answer briefly.\nUse French.",
    );
  });

  it("can edit and clear the speech provider when the catalog fails", async () => {
    const { page, runtimeConfig } = createTalkMutationHarness({
      catalogRequest: () => Promise.reject(new Error("catalog unavailable")),
    });
    page.configObject = { talk: { realtime: { mode: "stt-tts" }, provider: "elevenlabs" } };
    const input = () =>
      page.querySelector<HTMLInputElement>(
        `input[aria-label="${t("talkPage.provider.title")}"][placeholder="${t("talkPage.revamp.defaultValue")}"]`,
      );
    await waitForSolid(() => expect(page.textContent).toContain("catalog unavailable"));
    expect(input()).toMatchObject({ disabled: false, value: "elevenlabs" });
    const before = input()!;
    before.value = "openai";
    page.configObject = {
      talk: { realtime: { mode: "stt-tts" }, provider: "elevenlabs", silenceTimeoutMs: 1500 },
    };
    await waitForSolid(() =>
      expect(page.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe("1500"),
    );
    expect(input() === before).toBe(true);
    expect(input()?.value).toBe("openai");
    input()!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(runtimeConfig.patchForm).toHaveBeenCalledWith(["talk", "provider"], "openai");
    input()!.value = "";
    input()!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(runtimeConfig.removeFormValue).toHaveBeenCalledWith(["talk", "provider"]);
  });
});
