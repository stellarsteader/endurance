import { credentialName, type Redactor } from "./redact";
import { sensitiveField, type SnapshotDom } from "./snapshot";

interface Sparse<T> { index: number[]; value?: T[] }
interface DocumentSnapshot {
  frameId: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  contentHeight?: number;
  nodes: {
    backendNodeId: number[];
    parentIndex?: number[];
    nodeName: number[];
    attributes: number[][];
    inputValue?: Sparse<number>;
    textValue?: Sparse<number>;
    isClickable?: Sparse<boolean>;
  };
  layout: { nodeIndex: number[]; bounds: number[][]; styles: number[][] };
}

export interface DomSnapshot { strings: string[]; documents: DocumentSnapshot[] }

export function decodeDom({ strings, documents }: DomSnapshot, width: number, height: number, redact: Redactor) {
  return documents.map((doc) => {
    const x = doc.scrollOffsetX ?? 0, y = doc.scrollOffsetY ?? 0;
    const { nodes, layout } = doc;
    const laidOut = new Map(layout.nodeIndex.map((index, row) => [index, row]));
    const indexValue = (source?: Sparse<number>) => new Map(source?.index.map((index, row) => [index, strings[source.value?.[row] ?? -1]]));
    const inputValues = indexValue(nodes.inputValue);
    const textValues = indexValue(nodes.textValue);
    const clickable = new Set(nodes.isClickable?.index);
    const dom: SnapshotDom[] = nodes.backendNodeId.map((backend, index) => {
      const attrs: Record<string, string> = {};
      const attributes = nodes.attributes[index] ?? [];
      for (let i = 0; i < attributes.length; i += 2) attrs[strings[attributes[i]]] = strings[attributes[i + 1]];
      const value = inputValues.get(index) ?? textValues.get(index);
      const name = strings[nodes.nodeName[index]] || "";
      if (sensitiveField(attrs) || credentialName(attrs.name ?? "")) {
        redact.remember(value);
        redact.remember(attrs.value);
        delete attrs.value;
      }
      const row = laidOut.get(index);
      const box = row === undefined ? undefined : layout.bounds[row];
      const style = row === undefined ? [] : layout.styles[row] ?? [];
      const parent = laidOut.get(nodes.parentIndex?.[index] ?? -1);
      const inheritsPointer = parent !== undefined && strings[layout.styles[parent]?.[0]] === "pointer";
      const action = !/^(#|HTML$|BODY$)/.test(name) && (clickable.has(index) || attrs.onclick !== undefined || attrs.tabindex !== undefined || (strings[style[0]] === "pointer" && !inheritsPointer));
      const visible = Boolean(box && box[2] > 0 && box[3] > 0 &&
        box[0] < x + width && box[0] + box[2] > x && box[1] < y + height && box[1] + box[3] > y);
      return { backend, name, attrs, value, visible, laidOut: Boolean(box?.[2] && box[3]), action };
    });
    return { frame: strings[doc.frameId], dom, above: Math.max(0, Math.round(y)), below: Math.max(0, Math.round((doc.contentHeight ?? height) - y - height)) };
  });
}
