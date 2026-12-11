"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DEFAULT_APPEARANCE, toolCallDensityMode, useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { ChevronDownIcon, MinusIcon, PlusIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection, SettingsSwitch } from "./settings-layout";

const THEMES = [
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

const DEFAULT_THEME = "dark";

function Stepper({
  value,
  min,
  max,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex h-7 items-center rounded-md border">
      <button
        aria-label="Decrease"
        className="flex size-7 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40"
        disabled={value <= min}
        onClick={() => onChange(value - 1)}
        type="button"
      >
        <MinusIcon className="size-3.5" />
      </button>
      <span className="w-6 text-center text-sm tabular-nums">{value}</span>
      <button
        aria-label="Increase"
        className="flex size-7 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-40"
        disabled={value >= max}
        onClick={() => onChange(value + 1)}
        type="button"
      >
        <PlusIcon className="size-3.5" />
      </button>
    </div>
  );
}

function Slider({
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  return (
    <input
      className="h-1 w-40 cursor-pointer appearance-none rounded-full bg-foreground/15 accent-foreground"
      max={max}
      min={min}
      onChange={(event) => onChange(Number(event.target.value))}
      step={step}
      type="range"
      value={value}
    />
  );
}

function ResetButton({ show, onClick }: { show: boolean; onClick: () => void }) {
  return (
    <button
      className={cn(
        "text-(length:--settings-text-small) leading-[1.35] text-muted-foreground transition-opacity duration-150 hover:text-foreground",
        show ? "opacity-100" : "pointer-events-none opacity-0"
      )}
      inert={!show}
      onClick={onClick}
      type="button"
    >
      reset to default
    </button>
  );
}

export function AppearanceSettings() {
  const { theme, setTheme } = useTheme();
  const stored = useStore();
  const appearance = { ...DEFAULT_APPEARANCE, ...stored.appearance };
  const setAppearance = stored.setAppearance;
  const current = THEMES.find((item) => item.id === theme) ?? THEMES[1];
  const themeDirty = (theme ?? DEFAULT_THEME) !== DEFAULT_THEME;
  const typeDirty =
    appearance.chatFontSize !== DEFAULT_APPEARANCE.chatFontSize ||
    appearance.uiFontSize !== DEFAULT_APPEARANCE.uiFontSize ||
    appearance.codeFontSize !== DEFAULT_APPEARANCE.codeFontSize;
  const toolDensity = toolCallDensityMode(appearance.toolCallDensity);
  const agentDirty =
    toolDensity !== toolCallDensityMode(DEFAULT_APPEARANCE.toolCallDensity) ||
    appearance.chatWidth !== DEFAULT_APPEARANCE.chatWidth ||
    appearance.codeWordWrap !== DEFAULT_APPEARANCE.codeWordWrap ||
    appearance.themedDiffBackgrounds !== DEFAULT_APPEARANCE.themedDiffBackgrounds;

  return (
    <SettingsPage title="Appearance">
      <SettingsCard>
        <SettingsRow hint="Light or dark" label="Theme">
          <div className="flex items-center gap-3">
            <ResetButton onClick={() => setTheme(DEFAULT_THEME)} show={themeDirty} />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    className="flex h-7 items-center gap-1.5 rounded-md border px-2 text-sm outline-none hover:bg-muted/50 data-popup-open:bg-muted"
                    type="button"
                  />
                }
              >
                {current.label}
                <ChevronDownIcon className="size-3.5 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-36 p-1" sideOffset={6}>
                <DropdownMenuRadioGroup onValueChange={setTheme} value={current.id}>
                  {THEMES.map((item) => (
                    <DropdownMenuRadioItem
                      className="h-[26px] rounded-md py-0 text-sm font-normal"
                      key={item.id}
                      value={item.id}
                    >
                      {item.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </SettingsRow>
      </SettingsCard>

      <SettingsSection
        action={
          <ResetButton
            onClick={() => setAppearance({
              chatFontSize: DEFAULT_APPEARANCE.chatFontSize,
              uiFontSize: DEFAULT_APPEARANCE.uiFontSize,
              codeFontSize: DEFAULT_APPEARANCE.codeFontSize,
            })}
            show={typeDirty}
          />
        }
        label="Typography"
      >
        <SettingsCard>
          <SettingsRow hint="Font size for the interface" label="UI Font Size">
            <Stepper
              max={18}
              min={11}
              onChange={(uiFontSize) => setAppearance({ uiFontSize })}
              value={appearance.uiFontSize}
            />
          </SettingsRow>
          <SettingsRow hint="Font size for conversations" label="Chat Font Size">
            <Stepper min={13} max={20} value={appearance.chatFontSize} onChange={(chatFontSize) => setAppearance({ chatFontSize })} />
          </SettingsRow>
          <SettingsRow hint="Font size for code" label="Code Font Size">
            <Stepper
              max={18}
              min={11}
              onChange={(codeFontSize) => setAppearance({ codeFontSize })}
              value={appearance.codeFontSize}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        action={
          <ResetButton
            onClick={() => setAppearance({
              toolCallDensity: DEFAULT_APPEARANCE.toolCallDensity,
              chatWidth: DEFAULT_APPEARANCE.chatWidth,
              codeWordWrap: DEFAULT_APPEARANCE.codeWordWrap,
              themedDiffBackgrounds: DEFAULT_APPEARANCE.themedDiffBackgrounds,
            })}
            show={agentDirty}
          />
        }
        label="Agent Conversations"
      >
        <SettingsCard>
          <SettingsRow hint="Adjust how much detail is shown for tool calls" label="Tool Call Density">
            <Select
              onValueChange={(value) => {
                if (value === "compact" || value === "detailed") {
                  setAppearance({ toolCallDensity: value === "compact" ? 0 : DEFAULT_APPEARANCE.toolCallDensity });
                }
              }}
              value={toolDensity}
            >
              <SelectTrigger aria-label="Tool Call Density" size="sm">
                <SelectValue>{toolDensity === "compact" ? "Compact" : "Detailed"}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="compact">Compact</SelectItem>
                <SelectItem value="detailed">Detailed</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow hint="Set the maximum width of conversations" label="Chat Width">
            <Slider
              max={1120}
              min={560}
              onChange={(chatWidth) => setAppearance({ chatWidth })}
              step={20}
              value={appearance.chatWidth}
            />
            <div className="flex w-40 justify-between text-(length:--settings-text-meta) text-muted-foreground">
              <span>Narrow</span>
              <span>{appearance.chatWidth}px</span>
              <span>Wide</span>
            </div>
          </SettingsRow>
          <SettingsRow hint="Wrap long lines in code blocks" label="Code Block Word Wrap">
            <SettingsSwitch checked={appearance.codeWordWrap} label="Code Block Word Wrap" onChange={(codeWordWrap) => setAppearance({ codeWordWrap })} />
          </SettingsRow>
          <SettingsRow hint="Use themed background colors for inline code diffs" label="Themed Diff Backgrounds">
            <SettingsSwitch
              checked={appearance.themedDiffBackgrounds}
              label="Themed Diff Backgrounds"
              onChange={(themedDiffBackgrounds) => setAppearance({ themedDiffBackgrounds })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
