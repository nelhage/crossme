import React, { StrictMode, act } from "react";
import { render } from "@testing-library/react";

import ThePuzzle from "../puzzle";
import * as Crossword from "../crossword";
import type * as Types from "../types";
import { ClientContext, type CrossMeClient } from "../rpc";
import { PuzzleComponent } from "./puzzle";

// A client whose subscription never yields and never ends, so the
// component under test sees only its own local edits.
function fakeClient(updateFill: CrossMeClient["updateFill"]): CrossMeClient {
  return {
    updateFill,
    subscribe: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<never>(() => {}),
      }),
    }),
  } as unknown as CrossMeClient;
}

function renderPuzzle(
  updateFill: CrossMeClient["updateFill"],
  thePuzzle: Types.Puzzle = ThePuzzle
) {
  const ref = React.createRef<PuzzleComponent>();
  render(
    <StrictMode>
      <ClientContext.Provider value={fakeClient(updateFill)}>
        <PuzzleComponent ref={ref} puzzle={thePuzzle} gameId="game-1" />
      </ClientContext.Provider>
    </StrictMode>
  );
  const component = ref.current;
  if (!component) {
    throw new Error("PuzzleComponent did not mount");
  }
  return component;
}

// StrictMode double-invokes state updater functions in development, so
// an updater that sends the fill to the server would send it twice.
it("sends each local edit to the server exactly once", () => {
  const updateFill = vi.fn().mockResolvedValue({});
  const puzzle = renderPuzzle(
    updateFill as unknown as CrossMeClient["updateFill"]
  );

  act(() => {
    puzzle.onInput("a");
  });

  expect(updateFill).toHaveBeenCalledTimes(1);
  expect(updateFill.mock.calls[0][0]).toMatchObject({ gameId: "game-1" });
});

it("sends nothing for an edit that doesn't change the fill", () => {
  const updateFill = vi.fn().mockResolvedValue({});
  const puzzle = renderPuzzle(
    updateFill as unknown as CrossMeClient["updateFill"]
  );

  act(() => {
    puzzle.onClickCell({ row: 0, column: 1 });
  });

  expect(updateFill).not.toHaveBeenCalled();
});

// Physical keyboards are handled at the window level, since there is
// no focused input to type into.
it("fills the selected cell from a keydown", () => {
  const updateFill = vi.fn().mockResolvedValue({});
  const puzzle = renderPuzzle(
    updateFill as unknown as CrossMeClient["updateFill"]
  );

  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
  });

  expect(updateFill).toHaveBeenCalledTimes(1);
  expect(Crossword.fillAt(puzzle.state.game, { row: 0, column: 0 })?.fill).toBe(
    "A"
  );
});

it("leaves keystrokes aimed at a text box alone", () => {
  const updateFill = vi.fn().mockResolvedValue({});
  renderPuzzle(updateFill as unknown as CrossMeClient["updateFill"]);

  const input = document.createElement("input");
  document.body.appendChild(input);
  act(() => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", bubbles: true })
    );
  });
  input.remove();

  expect(updateFill).not.toHaveBeenCalled();
});

it("survives selecting a square that isn't part of any word", () => {
  const updateFill = vi.fn().mockResolvedValue({});
  const letter = { black: false, fill: "A" } as const;
  const puzzle = renderPuzzle(
    updateFill as unknown as CrossMeClient["updateFill"],
    {
      ...ThePuzzle,
      width: 4,
      height: 1,
      squares: [
        { ...letter, number: 1, clueAcross: 1, clueDown: 0 },
        { ...letter, clueAcross: 1, clueDown: 0 },
        { black: true },
        { ...letter, circled: true, clueAcross: 0, clueDown: 0 },
      ],
      across_clues: [{ number: 1, text: "Lava type" }],
      down_clues: [],
    }
  );
  expect(document.querySelector("#theclue")).toHaveTextContent("Lava type");

  act(() => {
    puzzle.onClickCell({ row: 0, column: 3 });
  });

  expect(document.querySelector("#theclue")).toHaveTextContent("(no clue)");
  expect(document.querySelector(".cell.selected")).toHaveClass("circled");
});
