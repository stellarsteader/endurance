export const CORPUS = [
  {
    category: "English prose",
    text: `At the first ferry stop, the ticket booth looked closed. A scrap of blue paper beside the window said that the morning crew would sell tickets on board. Elena walked down to the ramp and put her bicycle between two crates of empty flowerpots. The river had risen overnight, and the tops of the old dock pilings were level with the deck.
When the ferry pulled away, the deckhand asked everyone to move one step to the left. Elena thought he wanted to balance the boat, but he was clearing a path for a passenger with a red suitcase. On the opposite bank, a bakery was opening. The first customer propped the door open with a stone, and the steam from the ovens drifted into the street.`,
  },
  {
    category: "Korean prose",
    text: `아침에 시장에 도착하니 채소 가게 앞에 작은 의자가 세 개 놓여 있었다. 주인은 가장 낮은 의자에 앉아 상자에 적힌 날짜를 확인했다. 어제 내린 비로 길가의 흙이 젖어 있어서 손님들은 물웅덩이를 피해 가게 안쪽으로 돌아왔다. 나는 무 두 개와 대파 한 단을 골라 바구니에 담았다.
계산을 마치고 나오는데 건너편 수선집에서 재봉틀 소리가 들렸다. 유리창에는 오늘 오후에 찾아갈 옷의 번호가 적혀 있었다. 집에 돌아와 국을 끓이면서 내일도 시장에 갈까 생각했다. 남은 재료를 먼저 쓰기로 하고, 대신 주말에 가져갈 장바구니를 현관에 걸어 두었다.`,
  },
  {
    category: "TypeScript, Python and JSON",
    text: `TypeScript
type Stop = { name: string; minutes: number };
function departures(stops: Stop[]): string[] {
  return [...stops].sort((a, b) => a.minutes - b.minutes)
    .filter(({ minutes }) => minutes >= 0)
    .map(({ name, minutes }) => name + " in " + minutes + " min");
}

Python
def weekday_totals(rows):
    totals = {}
    for row in rows:
        day = row["weekday"]
        totals[day] = totals.get(day, 0) + row["rides"]
    return sorted(totals.items(), key=lambda item: (-item[1], item[0]))

JSON
{"line":"ferry-02","stops":[{"name":"East Landing","minutes":0},{"name":"West Landing","minutes":18}],"service":{"weekday":"Friday","rides":32,"accessible":true},"notes":["Ramp opens before departure","Bicycles board last"]}`,
  },
];

export const PROBE_SYSTEM = "Give a short acknowledgment.";
export const PROBE_TOOLS_TEXT = "Acknowledge the available tools without calling any.";
export const PROBE_IMAGE_TEXT = "Acknowledge the attached image.";
