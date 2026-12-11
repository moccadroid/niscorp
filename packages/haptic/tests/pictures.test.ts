import assert from 'node:assert/strict';
import { isTag } from 'domhandler';
import { ArtifactError, prepareArtifact } from '../src/artifact/index.js';
import type { FieldRule, RecordStage } from '../src/artifact/schema.js';
import { readRecords } from '../src/artifact/stage.js';
import { runAttempt } from '../src/discovery/attempt.js';
import type { Calls } from '../src/discovery/calls.js';
import { pictureFields } from '../src/discovery/pictures.js';
import { DiscoveryProfileSchema } from '../src/discovery/profile.js';
import { linksWithoutText, resolveAnswer, type ReadAnswer } from '../src/discovery/read.js';
import { buildLines, load } from '../src/discovery/view.js';
import { captureBody, type HttpSource } from '../src/web/source.js';

const URL_ = 'https://news.example/';
const page = (html: string): HttpSource => {
  const body = captureBody(new TextEncoder().encode(html));
  return {
    url: URL_,
    status: 200,
    headers: { 'content-type': ['text/html; charset=utf-8'] },
    encoded: body,
    body,
  };
};
const signal = AbortSignal.timeout(30_000);
const stageOf = (selector: string, fields: Record<string, FieldRule>): RecordStage => ({
  kind: 'records',
  format: 'html',
  render: false,
  selector,
  fields,
  required: [],
  where: null,
  limit: null,
});
const title: FieldRule = { selector: 'a', attribute: null };
const placeholder = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';

// Learns the picture rule from the cited records of a list, then reads every record of the page with it.
const learnAndRead = (html: string, selector: string, cited: number[]) => {
  const $ = load(html);
  const list = $(selector).toArray().filter(isTag);
  const fields = pictureFields({
    $,
    base: URL_,
    list,
    records: cited.map((i) => list[i] as (typeof list)[number]),
    pictures: cited.map((_, item) => ({ field: 'image', item })),
  });
  const records = readRecords(page(html), stageOf(selector, { title, ...fields }), signal);
  return { fields, images: records.map((r) => r.fields.image ?? null) };
};

{
  const item = (name: string) =>
    `<li class="item"><img class="logo" src="/logo.png"><img class="photo" src="${placeholder}" data-src="https://cdn.example/${name}.jpg"><a href="/${name}">Story ${name}</a></li>`;
  const { images } = learnAndRead(
    `<ul>${['a', 'b', 'c'].map(item).join('')}</ul>`,
    'li.item',
    [0, 2],
  );
  assert.deepEqual(images, [
    'https://cdn.example/a.jpg',
    'https://cdn.example/b.jpg',
    'https://cdn.example/c.jpg',
  ]);
  console.log(
    '[pass] pictures: a logo every item shows and a data: placeholder are never the picture',
  );
}

{
  const eager = (n: number) =>
    `<li class="item"><img src="https://cdn.example/${n}.jpg" data-src="https://cdn.example/${n}.jpg"><a href="/${n}">Story ${n}</a></li>`;
  const lazy = (n: number) =>
    `<li class="item"><img src="${placeholder}" data-src="https://cdn.example/${n}.jpg"><a href="/${n}">Story ${n}</a></li>`;
  const { fields, images } = learnAndRead(
    `<ul>${eager(1)}${lazy(2)}${lazy(3)}</ul>`,
    'li.item',
    [0, 1],
  );
  assert.equal(fields.image?.attribute, 'data-src');
  assert.deepEqual(images, [
    'https://cdn.example/1.jpg',
    'https://cdn.example/2.jpg',
    'https://cdn.example/3.jpg',
  ]);
  console.log(
    '[pass] pictures: eager and lazy items agree on the attribute every one of them gives',
  );
}

{
  const item = (n: number) =>
    `<li><img src="${placeholder}" lazy-srcset="https://cdn.example/${n}.jpg 1x, https://cdn.example/${n}@2x.jpg 2x"><a href="/${n}">Story ${n}</a></li>`;
  const { fields, images } = learnAndRead(`<ul>${[1, 2].map(item).join('')}</ul>`, 'li', [0, 1]);
  assert.equal(fields.image?.attribute, 'lazy-srcset');
  assert.deepEqual(images, ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg']);
  console.log('[pass] pictures: any attribute whose name ends in srcset is read as a srcset');
}

{
  const card = (n: number, picture: boolean) =>
    `<div class="card">${picture ? `<img src="https://cdn.example/x${n}.jpg">` : ''}<h3><a href="/x${n}">X${n}</a></h3></div>`;
  const { images } = learnAndRead(
    `<div class="grid">${card(1, true)}${card(2, true)}${card(3, false)}${card(4, true)}</div>`,
    'h3 > a',
    [0, 1],
  );
  assert.deepEqual(images, [
    'https://cdn.example/x1.jpg',
    'https://cdn.example/x2.jpg',
    null,
    'https://cdn.example/x4.jpg',
  ]);
  console.log(
    "[pass] pictures: an item's box stops below the next record, so an item without one gets none",
  );
}

{
  const html = `<ul>
    <li><img srcset="https://res.example/w_300,h_200/a.jpg 300w, https://res.example/w_600,h_400/a.jpg 600w"><a href="/a">A</a></li>
    <li><img src="/shared.png"><a href="/b">B</a></li>
    <li><img src="/shared.png"><a href="/c">C</a></li>
    <li><img src="${placeholder}"><a href="/d">D</a></li>
    <li><img src="pictures/e.jpg"><a href="/e">E</a></li>
  </ul>`;
  const image: FieldRule = { selector: 'img', attribute: 'srcset', picture: true };
  const srcset = readRecords(page(html), stageOf('li', { title, image }), signal);
  assert.equal(srcset[0]?.fields.image, 'https://res.example/w_300,h_200/a.jpg');
  const src = readRecords(
    page(html),
    stageOf('li', { title, image: { ...image, attribute: 'src' } }),
    signal,
  );
  assert.deepEqual(
    src.map((r) => r.fields.image),
    [null, null, null, null, 'https://news.example/pictures/e.jpg'],
  );
  console.log(
    '[pass] pictures: a srcset is read to its first space; a shared address, a data: address give none',
  );
}

{
  const html = `<ul><li><img src="https://cdn.example/a.jpg"><a href="/a">A</a></li><li><img src="https://cdn.example/b.jpg"><a href="/b">B</a></li></ul>`;
  const rule: FieldRule = { selector: 'img', attribute: 'src', picture: true };
  const records = readRecords(
    page(html),
    stageOf('li', { title, image: rule, thumbnail: rule }),
    signal,
  );
  assert.deepEqual(
    records.map((r) => [r.fields.image, r.fields.thumbnail]),
    [
      ['https://cdn.example/a.jpg', 'https://cdn.example/a.jpg'],
      ['https://cdn.example/b.jpg', 'https://cdn.example/b.jpg'],
    ],
  );
  console.log('[pass] pictures: two picture fields of one item may give the same picture');
}

{
  const html = `<div>
    <p><img src="https://cdn.example/wide.jpg"><a href="/s">Same story</a></p>
    <p><img src="https://cdn.example/small.jpg"><a href="/s">Same story</a></p>
  </div>`;
  const records = readRecords(
    page(html),
    stageOf('p', {
      title,
      link: { selector: 'a', attribute: 'href' },
      image: { selector: 'img', attribute: 'src', picture: true },
    }),
    signal,
  );
  assert.equal(records.length, 1);
  assert.equal(records[0]?.fields.image, 'https://cdn.example/wide.jpg');
  console.log(
    '[pass] pictures: two records equal but for their pictures come back once, with the first',
  );
}

{
  const $ = load('<ul><li><a href="/a">Story A</a></li><li><a href="/b">Story B</a></li></ul>');
  const lines = buildLines($);
  const answer = (fields: ReadAnswer['items'][number]['fields'][]): ReadAnswer => ({
    items: fields.map((f) => ({ fields: f })),
    count: null,
    limit: null,
    follow: null,
    next: null,
  });
  const options = { fieldNames: ['text', 'link', 'image'], mayFollow: false, base: URL_ };
  const cited = resolveAnswer(
    $,
    lines,
    answer([
      {
        text: { line: 1, text: 'Story A' },
        link: { line: 1, link: true },
        image: { line: 1, picture: true },
      },
      { text: { line: 2, text: 'Story B' }, image: { line: 2, picture: true } },
    ]),
    options,
  );
  assert.deepEqual(cited.problems, []);
  assert.deepEqual(
    cited.examples.map((e) => Object.keys(e)),
    [['text', 'link'], ['text']],
  );
  assert.deepEqual(cited.pictures, [
    { field: 'image', item: 0 },
    { field: 'image', item: 1 },
  ]);
  const only = resolveAnswer($, lines, answer([{ image: { line: 1, picture: true } }]), options);
  assert.deepEqual(only.problems, ['Item 1 gives only a picture: cite its text as well.']);
  const linkOnly = linksWithoutText(
    lines,
    answer([{ link: { line: 1, link: true }, image: { line: 1, picture: true } }]),
  );
  assert.equal(linkOnly.length, 1);
  console.log(
    '[pass] pictures: a picture citation is no example field, never stands alone, never cites text',
  );
}

{
  const artifact = (...stages: Record<string, unknown>[]) => ({
    stamp: { 'nisc.haptic': 2, 'nisc.prism': 3 },
    policy: { maxPages: 2, maxRedirects: 2, stripFragments: true, accept: { statuses: [200] } },
    stages,
    mapping: { $ref: '$.records' },
    outputSchema: { type: 'array' },
  });
  const records = (fields: Record<string, unknown>, required: string[] = []) => ({
    kind: 'records',
    format: 'html',
    render: false,
    selector: 'li',
    fields,
    required,
    where: null,
    limit: null,
  });
  const image = { selector: 'img', attribute: 'src', picture: true };
  const refused = (value: unknown, text: RegExp) =>
    assert.throws(
      () => prepareArtifact(value),
      (error) => error instanceof ArtifactError && text.test(error.message),
    );
  refused(artifact(records({ image: { ...image, attribute: null } })), /picture/);
  refused(artifact(records({ image: { ...image, list: true } })), /picture/);
  refused(
    artifact(
      { kind: 'links', format: 'html', render: false, selector: 'li', link: image, limit: 2 },
      records({ title: { selector: 'a', attribute: null } }),
    ),
    /picture/,
  );
  assert.ok(prepareArtifact(artifact(records({ image }))));
  console.log(
    '[pass] pictures: an artifact refuses a picture without an attribute, as a list, or as a link',
  );
}

{
  const html = `<ul>${[1, 2, 3, 4]
    .map(
      (n) =>
        `<li class="story"><img src="https://cdn.example/${n}.jpg"><a href="/s${n}">Story number ${n}</a></li>`,
    )
    .join('')}</ul>`;
  const attempt = async (withPictures: boolean) => {
    const read: ReadAnswer = {
      items: [1, 4].map((n) => ({
        fields: {
          text: { line: n, text: `Story number ${n}` },
          link: { line: n, link: true },
          ...(withPictures ? { image: { line: n, picture: true as const } } : {}),
        },
      })),
      count: null,
      limit: null,
      follow: null,
      next: null,
    };
    const questions: unknown[] = [];
    const calls: Calls = {
      event: () => {},
      jevLeft: () => Infinity,
      async agent(spec) {
        if (spec.job !== 'read-0') return null;
        return (await spec.validate(read as never)) === null ? (read as never) : null;
      },
      async decide(_job, state, asked) {
        questions.push(state);
        return Object.fromEntries(Object.keys(asked).map((k) => [k, true]));
      },
    };
    const report = await runAttempt({
      request: { url: URL_, instruction: 'the stories', outputSchema: null, linkDepth: 0 },
      pages: async () => page(html),
      calls,
      profile: DiscoveryProfileSchema.parse({}),
      signal,
    });
    return { report, questions };
  };
  const plain = await attempt(false);
  const pictured = await attempt(true);
  assert.equal(plain.report.status, 'ready');
  assert.equal(pictured.report.status, 'ready');
  const [before, after] = [plain.report.stages[0], pictured.report.stages[0]] as RecordStage[];
  assert.equal(after?.selector, before?.selector);
  assert.deepEqual(after?.required, before?.required);
  assert.deepEqual(after?.where, before?.where);
  assert.deepEqual({ ...after?.fields, image: undefined }, { ...before?.fields, image: undefined });
  assert.deepEqual(pictured.questions, plain.questions);
  assert.deepEqual(
    (pictured.report.data as { image: string }[]).map((item) => item.image),
    [1, 2, 3, 4].map((n) => `https://cdn.example/${n}.jpg`),
  );
  console.log(
    '[pass] pictures: a picture citation changes no list, required field, Jev question or where, and adds the pictures',
  );
}
