"use client";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { featureModels, saveFeatureModels, voiceModels } from "@/features/model-settings/feature-models";
import { decorateModel, modelPreferences } from "@/features/model-settings/preferences";
import { usePreferenceRevision } from "@/features/model-settings/use-chat-models";
import { locationLabel } from "@/lib/connections";
import { getModel } from "@/lib/models";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { VOICE_LANGUAGES } from "@/lib/voice-api";
import { LoaderCircleIcon, MicIcon, SquareIcon } from "lucide-react";
import { useState } from "react";
import { SettingsCard, SettingsPage, SettingsRow } from "./settings-layout";
import { openMicrophoneSettings, useVoiceRecording } from "./voice-recorder";

const trigger = "h-7 w-full rounded-[6px] text-sm";
const button = "h-7 shrink-0 rounded-[6px] px-2.5 text-(length:--settings-text-small)";

/** Records a few words and shows what the chosen model heard, through the same path as the composer. */
function TestRecording({ ready }: { ready: boolean }) {
  const [heard, setHeard] = useState<string>();
  const [error, setError] = useState<{ message: string; settings?: boolean }>();
  const voice = useVoiceRecording({ getText: () => "", setText: setHeard, onError: (message, settings) => setError({ message, settings }) });
  const hint = error ? (
    <>
      <span className="text-destructive">{error.message}</span>
      {error.settings && <Button className={button} onClick={() => void openMicrophoneSettings()} variant="ghost">Open System Settings</Button>}
    </>
  ) : heard ? (
    <span className="text-foreground">{heard}</span>
  ) : voice.state === "recording" ? (
    "Listening… Stop to transcribe."
  ) : voice.transcribing ? (
    "Transcribing…"
  ) : (
    "Record a few words to check the model and language."
  );
  return (
    <SettingsRow controlClassName="w-52" hint={hint} label="Test">
      {voice.state === "recording" ? (
        <Button className={button} onClick={() => void voice.stop()} variant="secondary">
          <SquareIcon className="size-3 fill-current" />
          Stop
        </Button>
      ) : voice.transcribing ? (
        <Button className={button} onClick={voice.cancel} variant="secondary">
          <LoaderCircleIcon className="size-3.5 animate-spin" />
          Cancel
        </Button>
      ) : (
        <Button
          className={button}
          disabled={!ready || !voice.available}
          onClick={() => {
            setHeard(undefined);
            setError(undefined);
            void voice.start();
          }}
          variant="secondary"
        >
          <MicIcon className="size-3.5" />
          Record
        </Button>
      )}
    </SettingsRow>
  );
}

export function VoiceSettings() {
  const { connections, setSettingsSection } = useStore();
  usePreferenceRevision();
  const choices = voiceModels().map(decorateModel);
  const { voice: chosen, voiceName, voiceLanguage } = featureModels();
  const current = choices.find((model) => model.id === chosen);
  const missing = chosen && !current ? getModel(chosen) : undefined;
  const missingName = missing ? modelPreferences(missing).displayName ?? voiceName ?? (missing.id ? missing.name : chosen) : undefined;
  const language = VOICE_LANGUAGES.find((item) => item.code === voiceLanguage);
  const connection = current ? connections.find((item) => item.id === (current.connectionId ?? current.runtime)) : undefined;

  return (
    <SettingsPage title="Voice">
      <SettingsCard>
        <SettingsRow
          controlClassName="w-52"
          hint={
            <>
              {missing
                ? "The chosen model is no longer available. Voice input is off until you choose one."
                : choices.length === 0
                  ? "No speech-to-text model is listed. Run Whisper on the Endurance vLLM server, or Qwen3-ASR on Ollama (frozenlab/qwen3-asr:0.6b, a community model)."
                  : "Transcribes what you record in the message box. Without a model, voice input is off."}{" "}
              A model appears here when its type is Speech to text.{" "}
              <Button className="inline h-auto border-0 p-0 text-(length:--settings-text-row) leading-[inherit] font-normal text-inherit underline underline-offset-2" onClick={() => setSettingsSection("models")} variant="link">
                Models
              </Button>
            </>
          }
          label="Speech-to-text model"
        >
          <Select
            disabled={!chosen && choices.length === 0}
            onValueChange={(value) => {
              if (value === null) return;
              const model = choices.find((item) => item.id === value);
              saveFeatureModels({ voice: model?.id, voiceName: model?.name });
            }}
            value={chosen ?? "none"}
          >
            <SelectTrigger aria-label="Speech-to-text model" className={trigger} size="sm">
              <SelectValue>{current?.name ?? missingName ?? "None"}</SelectValue>
            </SelectTrigger>
            <SelectContent fit="content">
              <SelectItem value="none">None</SelectItem>
              {missingName && chosen && <SelectItem disabled value={chosen}>{missingName}</SelectItem>}
              {choices.map((model) => (
                <SelectItem detail={model.providerLabel} key={model.id} value={model.id}>
                  {model.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow hint="Automatic lets the model detect the language you speak." label="Language">
          <Select
            onValueChange={(value) => {
              if (value === null) return;
              saveFeatureModels({ voiceLanguage: value === "auto" ? undefined : value });
            }}
            value={language ? language.code : "auto"}
          >
            <SelectTrigger aria-label="Recognition language" size="sm">
              <SelectValue>{language ? language.label : "Automatic"}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end" className="w-max max-w-(--available-width)">
              <SelectItem value="auto">Automatic</SelectItem>
              {VOICE_LANGUAGES.map((item) => (
                <SelectItem key={item.code} value={item.code}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
        {connection && (
          <SettingsRow controlClassName="w-52" hint="Each recording is sent there to be transcribed. Endurance doesn't keep recordings." label="Where recordings go">
            <span className={cn("max-w-full truncate text-sm leading-[1.4]", connection.location === "public" ? "text-foreground" : "text-muted-foreground")}>
              {connection.label} · {locationLabel(connection.location)}
            </span>
          </SettingsRow>
        )}
        <TestRecording ready={Boolean(current)} />
      </SettingsCard>
    </SettingsPage>
  );
}
