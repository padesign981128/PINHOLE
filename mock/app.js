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