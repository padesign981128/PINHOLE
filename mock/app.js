async function doFetchPost() {
  const r = await fetch('/demo?from=fetch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test': 'mock-fetch' },
    body: JSON.stringify({ hello: 'transparent-fetch' }),
  });
  document.getElementById('out').textContent =
    'FETCH ' + r.status + '\n' + await r.text();
}

function doXhrPost() {
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/demo?from=xhr');
  xhr.setRequestHeader('content-type', 'text/plain');
  xhr.onload = () => {
    document.getElementById('out').textContent =
      'XHR ' + xhr.status + '\n' + xhr.responseText;
  };
  xhr.onerror = () => {
    document.getElementById('out').textContent = 'XHR error';
  };
  xhr.send('hello-transparent-xhr');
}

async function testRange() {
  const r1 = await fetch('/mock/big', { headers: { Range: 'bytes=0-1023' } });
  const b1 = await r1.arrayBuffer();
  const r2 = await fetch('/mock/big', { headers: { Range: 'bytes=1048576-1049599' } });
  const b2 = await r2.arrayBuffer();
  document.getElementById('rangeOut').textContent =
    `r1: ${r1.status} len=${b1.byteLength} cr=${r1.headers.get('content-range')}\n` +
    `r2: ${r2.status} len=${b2.byteLength} cr=${r2.headers.get('content-range')}`;
}