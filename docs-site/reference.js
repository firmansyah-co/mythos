// The native disclosures and every link also work without scripts.
const filter = document.querySelector('#doc-filter');
const groups = document.querySelectorAll('.library details');
const statusLine = document.querySelector('#matches');
filter.hidden = false;
filter.labels[0].hidden = false;
filter.addEventListener('input', () => {
  const words = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let count = 0;
  for (const group of groups) {
    const heading = group.querySelector('summary').textContent;
    let visible = 0;
    for (const item of group.querySelectorAll('li')) {
      const path = item.querySelector('a').getAttribute('href');
      const text = [heading, item.textContent, path].join(' ').toLowerCase();
      item.hidden = !words.every(word => text.includes(word));
      if (!item.hidden) visible++;
    }
    group.hidden = visible === 0;
    group.open = words.length > 0 && visible > 0;
    count += visible;
  }
  statusLine.textContent = words.length ? count + (count === 1 ? ' match' : ' matches') : '';
});
