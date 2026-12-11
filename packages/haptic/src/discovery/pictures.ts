import type { CheerioAPI } from 'cheerio';
import { isTag, type Element } from 'domhandler';
import { pictureAddress } from '../artifact/picture.js';
import type { FieldRule, RecordStage } from '../artifact/schema.js';
import type { ExtractedRecord } from '../artifact/stage.js';
import { byStability, cssEscape } from './rules.js';

// After the labels and the where phrase, which never see pictures: the stage gains the picture fields and the records
// are read again with them, all of them and those the where phrase keeps.
export const addPictures = ({
  stage,
  records,
  extract,
  cited,
  ...learn
}: Omit<Parameters<typeof pictureFields>[0], 'records'> & {
  cited: Element[];
  stage: RecordStage;
  records: ExtractedRecord[];
  extract: (stage: RecordStage) => ExtractedRecord[];
}) => {
  const pictures = pictureFields({ ...learn, records: cited });
  const names = Object.keys(pictures);
  if (!names.length) return { names, all: records, kept: stage.where ? extract(stage) : records };
  stage.fields = { ...stage.fields, ...pictures };
  const all = extract({ ...stage, where: null });
  return { names, all, kept: stage.where ? extract(stage) : all };
};

// Each record's item box is the largest element at or above it that contains no other record of the list; its own
// picture is the first image in the box with an address no other box shows.
export const pictureFields = ({
  $,
  base,
  list,
  records,
  pictures,
}: {
  $: CheerioAPI;
  base: string;
  list: Element[];
  records: Element[];
  pictures: { field: string; item: number }[];
}): Record<string, FieldRule> => {
  if (!pictures.length) return {};
  const boxOf = itemBoxes(list);
  const images = (box: Element) => $(box).find('img').toArray().filter(isTag);
  const resolve = (address: string) => {
    try {
      return new URL(address, base).href;
    } catch {
      return null;
    }
  };
  const addresses = (img: Element): [string, string][] =>
    Object.entries(img.attribs).flatMap(([name, value]): [string, string][] => {
      const readable =
        name === 'src' ||
        name.endsWith('srcset') ||
        (name.startsWith('data-') && /^(https?:\/\/|\/)/i.test(value.trim()));
      const address = readable ? pictureAddress(value, name, resolve) : null;
      return address ? [[name, address]] : [];
    });
  const shownBy = new Map<string, number>();
  for (const box of new Set(boxOf.values()))
    for (const address of new Set(images(box).flatMap((img) => addresses(img).map(([, a]) => a))))
      shownBy.set(address, (shownBy.get(address) ?? 0) + 1);
  const ownAttributes = (img: Element) =>
    addresses(img)
      .filter(([, address]) => shownBy.get(address) === 1)
      .map(([name]) => name);
  const ownImage = (box: Element) => images(box).find((img) => ownAttributes(img).length) ?? null;

  const rule = (cited: Element[]): FieldRule | null => {
    const withBoxes = cited.map((record) => {
      const box = boxOf.get(record) ?? record;
      return { record, box, image: ownImage(box) };
    });
    const own = withBoxes.flatMap((c) => (c.image ? [{ ...c, image: c.image }] : []));
    const first = own[0];
    if (!first) return null;
    const boxesGiving = (name: string) =>
      [...new Set(boxOf.values())].filter((box) => {
        const image = ownImage(box);
        return image !== null && ownAttributes(image).includes(name);
      }).length;
    const attribute = ownAttributes(first.image)
      .filter((name) => own.every((c) => ownAttributes(c.image).includes(name)))
      .map((name) => ({ name, boxes: boxesGiving(name) }))
      .sort((a, b) => b.boxes - a.boxes)[0]?.name;
    if (!attribute) return null;
    const closest = withBoxes.every((c) => c.box === c.record)
      ? null
      : levels(first.box)
          .sort(byStability)
          .find((s) => withBoxes.every((c) => $(c.record).closest(s)[0] === c.box));
    if (closest === undefined) return null;
    const selector = [
      ...levels(first.image),
      ...(first.image.parent && isTag(first.image.parent) && first.image.parent.name === 'picture'
        ? ['picture img']
        : []),
    ]
      .sort(byStability)
      .find((s) => own.every((c) => $(c.box).find(s).toArray()[0] === c.image));
    if (!selector) return null;
    return { selector, attribute, ...(closest ? { closest } : {}), picture: true };
  };

  const fields: Record<string, FieldRule> = {};
  for (const field of new Set(pictures.map((p) => p.field))) {
    const cited = pictures.flatMap((p) =>
      p.field === field && records[p.item] ? [records[p.item] as Element] : [],
    );
    const found = rule(cited);
    if (found) fields[field] = found;
  }
  return fields;
};

const levels = (element: Element) => [
  element.name,
  ...(element.attribs.class ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((name) => `${element.name}.${cssEscape(name)}`),
];

// Each record's item box, climbing while the next element up contains no other record (and is not the body).
const itemBoxes = (list: Element[]) => {
  const count = new Map<Element, number>();
  for (const record of list)
    for (let up = record.parent; up && isTag(up); up = up.parent)
      count.set(up, (count.get(up) ?? 0) + 1);
  const boxes = new Map<Element, Element>();
  for (const record of list) {
    let box = record;
    for (
      let up = record.parent;
      up && isTag(up) && up.name !== 'body' && up.name !== 'html' && count.get(up) === 1;
      up = up.parent
    )
      box = up;
    boxes.set(record, box);
  }
  return boxes;
};
