import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNzb, serializeNzb, filenameFromSubject } from '../src/nzb.ts';
import type { NzbDocument } from '../src/types.ts';

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">\n';

test('parst ein einfaches NZB mit Meta, Gruppen und Segmenten', () => {
  const xml = HEAD + `<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
 <head><meta type="title">Mein Titel</meta><meta type="password">geheim</meta><meta type="tag">a</meta><meta type="tag">b</meta></head>
 <file poster="me@x.de" date="1700000000" subject="&quot;a.rar&quot; yEnc (1/2)">
  <groups><group>alt.binaries.a</group><group>alt.binaries.b</group></groups>
  <segments>
   <segment bytes="100" number="1">one@x</segment>
   <segment bytes="50" number="2">two@x</segment>
  </segments>
 </file>
</nzb>`;
  const d = parseNzb(xml);
  assert.deepEqual(d.meta.title, ['Mein Titel']);
  assert.deepEqual(d.meta.password, ['geheim']);
  assert.deepEqual(d.meta.tag, ['a', 'b']);
  assert.equal(d.files.length, 1);
  const f = d.files[0]!;
  assert.equal(f.subject, '"a.rar" yEnc (1/2)');
  assert.equal(f.poster, 'me@x.de');
  assert.equal(f.date, 1700000000);
  assert.deepEqual(f.groups, ['alt.binaries.a', 'alt.binaries.b']);
  assert.deepEqual(f.segments, [
    { number: 1, bytes: 100, messageId: 'one@x' },
    { number: 2, bytes: 50, messageId: 'two@x' },
  ]);
});

test('dekodiert Entities in Attributen und Text', () => {
  const xml = `<nzb><file subject="A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos; &#65;&#x42; &#x1F600;" poster="p" date="1">
<groups><group>g</group></groups><segments><segment bytes="1" number="1">a&amp;b@x</segment></segments></file></nzb>`;
  const d = parseNzb(xml);
  assert.equal(d.files[0]!.subject, 'A & B <x> "q" \'s\' AB \u{1F600}');
  assert.equal(d.files[0]!.segments[0]!.messageId, 'a&b@x');
});

test('akzeptiert einfache und doppelte Anführungszeichen, beliebige Attributreihenfolge', () => {
  const xml = `<nzb><file date='5' subject='s "x"' poster='p'><groups><group>g</group></groups>
<segments><segment number='1' bytes='9'>id1</segment><segment number="2" bytes = "8" >id2</segment></segments></file></nzb>`;
  const d = parseNzb(xml);
  assert.equal(d.files[0]!.subject, 's "x"');
  assert.equal(d.files[0]!.date, 5);
  assert.equal(d.files[0]!.segments[1]!.bytes, 8);
});

test('CDATA, Kommentare und Spitzklammern in Message-IDs', () => {
  const xml = `<nzb><!-- Kommentar <file> --><file subject="s" poster="p" date="1"><groups><group><![CDATA[alt.x]]></group></groups>
<segments><segment bytes="1" number="1"><![CDATA[<abc@def>]]></segment><!-- c --><segment bytes="1" number="2"> &lt;ghi@j&gt; </segment></segments></file>
<meta type="password"><![CDATA[p&w<d>]]></meta></nzb>`;
  const d = parseNzb(xml);
  assert.deepEqual(d.files[0]!.groups, ['alt.x']);
  assert.deepEqual(d.files[0]!.segments.map((s) => s.messageId), ['abc@def', 'ghi@j']);
  assert.deepEqual(d.meta.password, ['p&w<d>']);
});

test('Namespace-Präfixe und Selbstschließer', () => {
  const xml = `<n:nzb xmlns:n="http://www.newzbin.com/DTD/2003/nzb"><n:file n:subject="s" poster="p" date="1"><n:groups><n:group>g</n:group></n:groups>
<n:segments><n:segment bytes="1" number="1">x@y</n:segment></n:segments></n:file><n:file subject="leer" poster="p" date="1"/></n:nzb>`;
  const d = parseNzb(xml);
  assert.equal(d.files.length, 1);
  assert.equal(d.files[0]!.subject, 's');
});

test('Segmente werden sortiert und Duplikate entfernt', () => {
  const xml = `<nzb><file subject="s" poster="p" date="1"><groups><group>g</group></groups><segments>
<segment bytes="3" number="3">c@x</segment><segment bytes="1" number="1">a@x</segment><segment bytes="2" number="2">b@x</segment>
<segment bytes="9" number="2">dup@x</segment><segment bytes="1" number="1">dup1@x</segment></segments></file></nzb>`;
  const d = parseNzb(xml);
  assert.deepEqual(d.files[0]!.segments.map((s) => s.messageId), ['a@x', 'b@x', 'c@x']);
});

test('BOM am Anfang wird toleriert', () => {
  const xml = '\ufeff' + `<nzb><file subject="s" poster="p" date="1"><segments><segment bytes="1" number="1">a@x</segment></segments></file></nzb>`;
  assert.equal(parseNzb(xml).files.length, 1);
});

test('ungültige Eingaben werfen deutsche Fehler', () => {
  assert.throws(() => parseNzb(''), /Ungültiges NZB/);
  assert.throws(() => parseNzb('<html><body>hallo</body></html>'), /Ungültiges NZB.*<nzb>/);
  assert.throws(() => parseNzb('<nzb></nzb>'), /keine Dateien/);
  assert.throws(() => parseNzb('<nzb><file subject="s"><segments></segments></file></nzb>'), /keine Dateien/);
  assert.throws(() => parseNzb('kein xml'), /Ungültiges NZB/);
});

test('Round-trip serialize -> parse inkl. Sonderzeichen', () => {
  const doc: NzbDocument = {
    meta: { title: ['A & B <c>'], password: ['pw"1'] },
    files: [{
      subject: '[1/2] - "Datei & <x>.rar" yEnc (1/2)',
      poster: 'Jörg <j@x.de>',
      date: 1234567890,
      groups: ['alt.binaries.test', 'alt.binaries.x'],
      segments: [{ number: 1, bytes: 111, messageId: 'a@b' }, { number: 2, bytes: 222, messageId: 'c@d' }],
    }],
  };
  const xml = serializeNzb(doc);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /xmlns="http:\/\/www\.newzbin\.com\/DTD\/2003\/nzb"/);
  assert.deepEqual(parseNzb(xml), doc);
});

test('Performance: 100.000 Segmente (>10 MB) in vertretbarer Zeit', () => {
  const parts: string[] = [HEAD, '<nzb>'];
  for (let f = 0; f < 100; f++) {
    parts.push(`<file poster="p" date="1" subject="&quot;file${f}.rar&quot; yEnc (1/1000)"><groups><group>alt.binaries.test</group></groups><segments>`);
    for (let s = 1; s <= 1000; s++) parts.push(`<segment bytes="716800" number="${s}">part${s}of${f}.abcdefghijklmnopqrstuvwx@news.example.com</segment>`);
    parts.push('</segments></file>');
  }
  parts.push('</nzb>');
  const xml = parts.join('\n');
  const t0 = performance.now();
  const d = parseNzb(xml);
  const ms = performance.now() - t0;
  console.log(`# parseNzb: ${(xml.length / 1e6).toFixed(1)} MB, 100000 Segmente in ${ms.toFixed(0)} ms`);
  assert.equal(d.files.length, 100);
  assert.equal(d.files[99]!.segments.length, 1000);
});

test('filenameFromSubject', () => {
  assert.equal(filenameFromSubject('[01/10] - "Mein Film.part01.rar" yEnc (1/50)'), 'Mein Film.part01.rar');
  assert.equal(filenameFromSubject('foo bar.mkv yEnc (1/50)'), 'bar.mkv');
  assert.equal(filenameFromSubject('movie.part01.rar yEnc (1/50)'), 'movie.part01.rar');
  assert.equal(filenameFromSubject('x - archive.7z.001 - yEnc (3/9)'), 'archive.7z.001');
  assert.equal(filenameFromSubject('a1b2c3d4e5f6a7b8'), null);
  assert.equal(filenameFromSubject(''), null);
  assert.equal(filenameFromSubject('""  yEnc'), null);
});
