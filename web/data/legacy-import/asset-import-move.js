export function createImportMove(enabled, signal, onFailure) {
  const completed = [];
  return {
    record(source, receipt) {
      if (enabled && source.removeFile && receipt) completed.push({source, receipt});
    },
    remove(reader) {
      return deleteMovedSources(completed, reader, signal, onFailure);
    },
    retainedMessage() {
      return `元ファイルを保持 ${completed.length}件`;
    },
  };
}

async function deleteMovedSources(completed, reader, signal, onFailure) {
  if (!completed.length || !window.confirm(`取り込みが完了した ${completed.length} 件の元ファイルを削除しますか？`))
    return "";
  let removed = 0;
  let retained = 0;
  for (const {source, receipt} of completed) {
    if (signal.aborted) {
      retained = completed.length - removed;
      break;
    }
    try {
      await source.removeFile(reader, receipt.hash, signal);
      removed++;
    } catch (error) {
      retained++;
      onFailure(source, error);
    }
  }
  return `元ファイルを削除 ${removed}件 ／ 元ファイルを保持 ${retained}件`;
}
