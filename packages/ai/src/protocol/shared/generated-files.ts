import { isPlainObject, optionalObject, text } from "../../values/errors.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import type { GeneratedFile } from "../ir/output-details.ts";
import { parseProviderJson } from "../wire/json.ts";
import { SSEParser } from "../wire/sse.ts";

export interface GeneratedFileReference {
  readonly id: string;
  readonly containerId: string | null;
  readonly named: boolean;
}

export type RegisterFiles = (
  files: readonly GeneratedFileReference[],
) => Promise<ReadonlyMap<string, string>>;

export const convertedContainer = "cntr_gw_";

const maxFiles = 1_000;
const maxEventBytes = 128 * 1024 * 1024;
export const codeOutputType = /^(?:bash_)?code_execution_output$/;
const codeResultType = /^(?:bash_)?code_execution_tool_result$/;
const encoder = new TextEncoder();

export function isFileCitation(value: unknown): boolean {
  return isPlainObject(value) && value.type === "container_file_citation";
}

export function readFileCitation(
  value: unknown,
  adaptations: Adaptations,
): GeneratedFile | undefined {
  const { file_id: id, container_id: container, filename } = optionalObject(value);
  if (!text(id) || !text(container)) {
    adaptations.add("generated_file");
    return undefined;
  }
  return { id: text(id), container: text(container), name: text(filename) || text(id) };
}

export function readCodeOutputFiles(content: unknown, run: string): GeneratedFile[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry) =>
    isPlainObject(entry) && codeOutputType.test(String(entry.type)) && text(entry.file_id)
      ? [
          {
            id: text(entry.file_id),
            container: convertedContainer + run.replace(/[^A-Za-z0-9]/g, "_"),
            name: text(entry.file_id),
          },
        ]
      : [],
  );
}

function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isPlainObject) : [];
}

function writtenFiles(payload: Record<string, unknown>): Record<string, unknown>[] {
  const bodies = [payload, optionalObject(payload.response), optionalObject(payload.message)];
  const items = [...bodies.flatMap(({ output }) => objects(output)), optionalObject(payload.item)];
  const parts = [
    ...items.filter(({ type }) => type === "message").flatMap(({ content }) => objects(content)),
    optionalObject(payload.part),
  ];
  const annotations = [
    ...parts
      .filter(({ type }) => type === "output_text")
      .flatMap((part) => objects(part.annotations)),
    optionalObject(payload.annotation),
  ];
  const blocks = [
    ...bodies.flatMap(({ content }) => objects(content)),
    optionalObject(payload.content_block),
  ];
  const outputs = blocks
    .filter(({ type }) => codeResultType.test(text(type)))
    .flatMap(({ content }) => objects(optionalObject(content).content));
  return [
    ...annotations.filter(isFileCitation),
    ...outputs.filter(({ type }) => codeOutputType.test(text(type))),
  ];
}

function collectReferences(payload: unknown): Map<string, GeneratedFileReference> {
  const found = new Map<string, GeneratedFileReference>();
  for (const file of writtenFiles(optionalObject(payload)).slice(0, maxFiles)) {
    const id = text(file.file_id);
    if (!id) continue;
    const container = text(file.container_id);
    found.set(id, {
      id,
      containerId: container && !container.startsWith(convertedContainer) ? container : null,
      named: file.filename !== id,
    });
  }
  return found;
}

function createRegistrar(register: RegisterFiles) {
  const names = new Map<string, string>();
  const known = new Set<string>();
  return async (json: string, wire: string): Promise<string> => {
    if (!json.includes('"file_id"')) return wire;
    const found = collectReferences(parseProviderJson(json));
    const added = [...found.values()].filter(({ id }) => !known.has(id));
    if (added.length) {
      for (const { id } of added) known.add(id);
      for (const [id, name] of await register(added)) names.set(id, name);
    }
    let named = wire;
    for (const id of found.keys()) {
      const name = names.get(id);
      if (name !== undefined)
        named = named.replaceAll(
          `"filename":${JSON.stringify(id)}`,
          () => `"filename":${JSON.stringify(name)}`,
        );
    }
    return named;
  };
}

export function registerUnaryFiles(json: string, register: RegisterFiles): Promise<string> {
  return createRegistrar(register)(json, json);
}

export function createGeneratedFileStream(
  register: RegisterFiles,
): TransformStream<Uint8Array, Uint8Array> {
  const parser = new SSEParser(maxEventBytes);
  const registrar = createRegistrar(register);
  async function relay(
    bytes: Uint8Array,
    final: boolean,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): Promise<void> {
    const { events, error } = parser.read(bytes, final);
    for (const event of events) {
      const wire = await registrar(event.data, event.wire);
      controller.enqueue(
        wire === event.wire && event.wireBytes ? event.wireBytes : encoder.encode(wire),
      );
    }
    if (error) throw error;
  }
  return new TransformStream({
    transform: (chunk, controller) => relay(chunk, false, controller),
    flush: (controller) => relay(new Uint8Array(0), true, controller),
  });
}
