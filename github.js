export async function fetchVaultFromGitHub({ owner, repo, path, token }) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
  });

  if (res.status === 404) {
    return { exists: false, data: null, sha: null };
  }
  if (!res.ok) {
    throw new Error(`GitHub fetch failed (${res.status})`);
  }

  const json = await res.json();
  const binaryStr = atob(json.content.replace(/\n/g, ""));
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return { exists: true, data: bytes.buffer, sha: json.sha };
}

export async function uploadVaultToGitHub({ owner, repo, path, token, arrayBuffer, sha }) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  const body = {
    message: `Update vault (${new Date().toISOString()})`,
    content: btoa(binary),
    ...(sha ? { sha } : {}),
  };

  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (res.status === 409) throw new Error("CONFLICT");
  if (!res.ok) throw new Error(`GitHub upload failed (${res.status})`);

  const json = await res.json();
  return json.content.sha;
}
