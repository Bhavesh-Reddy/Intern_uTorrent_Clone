export interface PickedFile { path: string; file: File }
export interface Picked { name: string; files: PickedFile[] }

function arrange(folder: string | undefined, files: PickedFile[]): Picked {
  files.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));
  // A single file is shared as a file, even when it was picked through its folder.
  if (files.length === 1) return { name: files[0].file.name, files: [{ ...files[0], path: files[0].file.name }] };
  return { name: folder || 'New torrent', files };
}

/** Reads dropped files and folders. Paths are relative to the dropped folder. */
export async function readDroppedFiles(data: DataTransfer): Promise<Picked> {
  // Entries must be taken synchronously; the list is emptied as soon as the handler yields.
  const entries = [...data.items].map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => e !== null);
  const files: PickedFile[] = [];
  const walk = async (entry: FileSystemEntry, path: string): Promise<void> => {
    if (entry.isFile) {
      files.push({ path, file: await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)) });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail)); // at most 100 at a time
      if (batch.length === 0) return;
      for (const child of batch) await walk(child, path ? `${path}/${child.name}` : child.name);
    }
  };
  const onlyFolder = entries.length === 1 && entries[0].isDirectory;
  for (const e of entries) await walk(e, onlyFolder ? '' : e.name);
  return arrange(onlyFolder ? entries[0].name : undefined, files);
}

/** Files from an <input type="file">, with or without webkitdirectory. */
export function readInputFiles(list: FileList): Picked {
  const files = [...list].map((file) => ({ path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name, file }));
  return arrange(list[0]?.webkitRelativePath.split('/')[0], files);
}
