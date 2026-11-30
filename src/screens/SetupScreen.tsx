import { useRef, useState, type FormEvent } from "react";
import { useStore } from "zustand";
import { Button } from "@/components/Button";
import { Card } from "@/components/Card";
import { ColourPicker } from "@/components/ColourPicker";
import { DieCube } from "@/components/DieCube";
import { FOCUS_RING } from "@/components/focusRing";
import { FormRow } from "@/components/FormRow";
import { Icon } from "@/components/Icon";
import { SegmentedControl, type SegmentedOption } from "@/components/SegmentedControl";
import { TextField } from "@/components/TextField";
import { Toggle } from "@/components/Toggle";
import { COLOURS, HOST_COLOUR } from "@/config/players";
import type { Colour, Difficulty, GameMode } from "@/contract/types";
import { INVALID_NAME_MESSAGE, SETUP_TEXT } from "@/feedback/copy";
import { isValidName } from "@/interaction/formChecks";
import type { GameStore } from "@/store/gameStore";
import { useUiStore } from "@/store/uiStore";

const SEAT_COUNTS = { "2": 2, "3": 3, "4": 4 } as const;
type SeatChoice = keyof typeof SEAT_COUNTS;

const SEAT_OPTIONS: readonly SegmentedOption<SeatChoice>[] = [
  { value: "2", label: "2" },
  { value: "3", label: "3" },
  { value: "4", label: "4" },
];

const MODE_OPTIONS: readonly SegmentedOption<GameMode>[] = [
  { value: "HUMAN_VS_HUMAN", label: SETUP_TEXT.friends, icon: "users" },
  { value: "HUMAN_VS_AI", label: SETUP_TEXT.computer, icon: "monitor" },
];

const DIFFICULTY_OPTIONS: readonly SegmentedOption<Difficulty>[] = [
  { value: "EASY", label: SETUP_TEXT.easy },
  { value: "NORMAL", label: SETUP_TEXT.normal },
];

export interface SetupScreenProps {
  store: GameStore;
}

export function SetupScreen({ store }: SetupScreenProps) {
  const createRoom = useStore(store, (state) => state.createRoom);
  const goTo = useUiStore((state) => state.goTo);
  const goToLobby = useUiStore((state) => state.goToLobby);
  const rememberSetup = useUiStore((state) => state.rememberSetup);
  const last = useUiStore((state) => state.lastSetup); // D2 FR-33: start from the previous game

  // FR-SYS-01 ALT-01-1: this screen owns these and no failure resets them, so a retry is one press.
  const [seats, setSeats] = useState<SeatChoice>(last?.seats ?? "4");
  // Rida (D2): a game in a few clicks
  const [mode, setMode] = useState<GameMode>(last?.mode ?? "HUMAN_VS_AI");
  const [difficulty, setDifficulty] = useState<Difficulty>(last?.difficulty ?? "NORMAL");
  const [name, setName] = useState(last?.name ?? "");
  // FR-SYS-01, D2 FR-06: the server builds the room's colours clockwise from this one.
  const [colour, setColour] = useState<Colour>(last?.colour ?? HOST_COLOUR);
  // The server plays the rule; this only asks for it. On by default, like the LGS.
  const [captureToEnterHome, setCaptureToEnterHome] = useState(last?.captureToEnterHome ?? true);
  const [nameError, setNameError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const nameFieldRef = useRef<HTMLInputElement>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;

    if (!isValidName(name)) {
      setNameError(INVALID_NAME_MESSAGE);
      nameFieldRef.current?.focus();
      return;
    }

    setNameError(null);
    setSubmitting(true);
    rememberSetup({ seats, mode, difficulty, name: name.trim(), colour, captureToEnterHome });
    const result = await createRoom({
      displayName: name.trim(),
      mode,
      seats: SEAT_COUNTS[seats],
      ...(mode === "HUMAN_VS_AI" ? { aiDifficulty: difficulty } : {}),
      rules: { captureToEnterHome },
      colour,
    });
    if (result.ok) {
      goToLobby();
      return;
    }

    // Anything that isn't about the name has already gone to a toast.
    setSubmitting(false);
    if (result.field === "name") {
      setNameError(result.message);
      nameFieldRef.current?.focus();
    }
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col justify-center gap-4 p-4 pt-14">
      <Card className="relative !px-7 pb-5 pt-9">
        {/* The die sits on the card's top edge, like a badge. Decoration only. */}
        <span aria-hidden="true" className="absolute -top-8 left-1/2 -translate-x-1/2">
          <span className="die-scene block !my-0 [--die:3.5rem]">
            <DieCube value={5} shaded />
          </span>
        </span>

        <h1 tabIndex={-1} className={`text-3xl font-bold text-high ${FOCUS_RING}`}>
          {SETUP_TEXT.title}
        </h1>
        <span aria-hidden="true" className="mt-2 block h-1 w-14 rounded-full bg-accent" />

        <form
          noValidate
          onSubmit={(event) => void handleSubmit(event)}
          className="mt-5 flex flex-col gap-4"
        >
          <FormRow label={SETUP_TEXT.players} icon="users">
            <SegmentedControl
              label={SETUP_TEXT.players}
              options={SEAT_OPTIONS}
              value={seats}
              onChange={setSeats}
            />
          </FormRow>

          <FormRow label={SETUP_TEXT.gameType} icon="gamepad">
            <SegmentedControl
              label={SETUP_TEXT.gameType}
              options={MODE_OPTIONS}
              value={mode}
              onChange={setMode}
            />
          </FormRow>

          {mode === "HUMAN_VS_AI" && (
            <FormRow label={SETUP_TEXT.difficulty} icon="bars">
              <SegmentedControl
                label={SETUP_TEXT.difficulty}
                options={DIFFICULTY_OPTIONS}
                value={difficulty}
                onChange={setDifficulty}
              />
            </FormRow>
          )}

          <TextField
            ref={nameFieldRef}
            label={SETUP_TEXT.name}
            icon="user"
            value={name}
            onChange={(typed) => {
              setName(typed);
              setNameError(null);
            }}
            error={nameError}
            autoComplete="off"
          />

          <FormRow label={SETUP_TEXT.colour} icon="palette">
            <ColourPicker
              label={SETUP_TEXT.colour}
              colours={COLOURS}
              value={colour}
              onChange={setColour}
              disabled={submitting}
            />
          </FormRow>

          <FormRow label={SETUP_TEXT.houseRule} icon="shield">
            <Toggle
              label={SETUP_TEXT.captureToEnterHome}
              checked={captureToEnterHome}
              onChange={setCaptureToEnterHome}
              disabled={submitting}
            />
            <p className="-mt-1 text-xs text-mid">{SETUP_TEXT.captureToEnterHomeHint}</p>
          </FormRow>

          <div className="mt-1 flex items-center justify-between gap-2 border-t border-soft pt-4">
            {/* Off while a request is out, so a room can't be created behind the player's back. */}
            <Button variant="ghost" disabled={submitting} onClick={() => goTo("main")}>
              <Icon name="chevronLeft" className="h-4 w-4" />
              {SETUP_TEXT.back}
            </Button>
            <Button type="submit" size="lg" pending={submitting}>
              {!submitting && <Icon name="play" className="h-4 w-4" />}
              {SETUP_TEXT.start}
            </Button>
          </div>
        </form>
      </Card>
    </main>
  );
}
