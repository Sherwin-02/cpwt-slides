// Sections: named dividers that group a show's slides, e.g. one per event.
//
// show.sections is the ordered list [{ id, name }]. Each slide may carry
// slide.section (a section id). Slides with no section (or one that no longer
// exists) sit in a group before the first section, with no heading.
// show.slides always stays in display order, grouped by section, so GO, cue
// numbers and the remote keep using it exactly as before.

export function sectionsOf(show) {
  if (!show) return [];
  if (!Array.isArray(show.sections)) show.sections = [];
  return show.sections;
}

// Puts show.slides into section order (stable within each section) and clears
// references to sections that are gone.
export function normalize(show) {
  const sections = sectionsOf(show);
  const rank = new Map(sections.map((s, i) => [s.id, i]));
  for (const t of show.slides) if (t.section != null && !rank.has(t.section)) delete t.section;
  const keyed = show.slides.map((t, i) => [rank.has(t.section) ? rank.get(t.section) : -1, i, t]);
  keyed.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  show.slides = keyed.map((k) => k[2]);
  return show;
}

// [{ section: {id,name} | null, slides: [{ slide, index }] }] in display order.
// The no-section group is only listed when it has slides, or when there are no
// sections at all. Empty sections are listed (they show their heading).
export function groupsOf(show) {
  const sections = sectionsOf(show);
  const slides = show ? show.slides : [];
  const byId = new Map(sections.map((s) => [s.id, { section: s, slides: [] }]));
  const loose = { section: null, slides: [] };
  slides.forEach((slide, index) => (byId.get(slide.section) || loose).slides.push({ slide, index }));
  const out = [];
  if (loose.slides.length || !sections.length) out.push(loose);
  for (const s of sections) out.push(byId.get(s.id));
  return out;
}

// The section new slides go into: the last one, if there are any.
export function lastSectionId(show) {
  const sections = sectionsOf(show);
  return sections.length ? sections[sections.length - 1].id : undefined;
}

// Moves slide `id` so it sits before slide `beforeId` (or at the end of
// `sectionId` when beforeId is null). Returns true if anything changed.
export function moveSlideTo(show, id, { beforeId = null, sectionId = undefined } = {}) {
  const slides = show.slides;
  const from = slides.findIndex((t) => t.id === id);
  if (from < 0 || id === beforeId) return false;
  const slide = slides[from];
  const oldOrder = slides.map((t) => `${t.id}:${t.section ?? ''}`).join(',');
  slides.splice(from, 1);
  if (beforeId) {
    const at = slides.findIndex((t) => t.id === beforeId);
    if (at < 0) { slides.splice(from, 0, slide); return false; }
    if (slides[at].section == null) delete slide.section; else slide.section = slides[at].section;
    slides.splice(at, 0, slide);
  } else {
    if (sectionId == null) delete slide.section; else slide.section = sectionId;
    // After the last slide of that section (normalize keeps sections in order).
    let at = -1;
    slides.forEach((t, i) => { if ((t.section ?? null) === (sectionId ?? null)) at = i; });
    slides.splice(at < 0 ? slides.length : at + 1, 0, slide);
  }
  normalize(show);
  return show.slides.map((t) => `${t.id}:${t.section ?? ''}`).join(',') !== oldOrder;
}
