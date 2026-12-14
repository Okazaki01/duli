import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createBackup, verifyPackage, latestBackup } from './backup.mjs';
import { restoreDrill } from './restore.mjs';
import { uuidPattern, requireThat } from './windows-common.mjs';
import { prepareRecoveryKey } from './key-custody.mjs';
import { upgradePortableBackup, importPortableBackup } from './portable-recovery.mjs';

const [action, rootArg, workArg, encodedOptions] = process.argv.slice(2);
try {
  requireThat(process.platform === 'win32' && rootArg && workArg, 'WINDOWS_LAUNCHER_REQUIRED');
  const root = resolve(rootArg), work = resolve(workArg);
  requireThat(!encodedOptions || (encodedOptions.length <= 65536 && /^[A-Za-z0-9+/=]+$/.test(encodedOptions)), 'LAUNCH_OPTIONS_INVALID');
  const options = encodedOptions ? JSON.parse(Buffer.from(encodedOptions, 'base64').toString('utf8')) : {};
  if (action === 'key-setup') {
    requireThat(options.keyDirectory, 'RECOVERY_KEY_DIRECTORY_REQUIRED');
    const custody = await prepareRecoveryKey(root, resolve(options.keyDirectory));
    console.log('恢复密钥已保存并核验。请妥善保留该文件，也可另复制一份到 U 盘。');
    console.log('密钥位置 ' + custody.path);
    console.log('密钥编号 ' + custody.keyId);
  } else if (action === 'import' || action === 'import-drill') {
    requireThat(options.keyFile && options.sourceDirectory && options.destinationDirectory, 'IMPORT_PATHS_REQUIRED');
    const result = await importPortableBackup(options.sourceDirectory, options.keyFile, options.destinationDirectory);
    console.log('所选备份已完成独立密钥验证，并导入到 ' + result.directory);
    if (action === 'import-drill') {
      const drill = await restoreDrill(result.directory, work);
      console.log('换机恢复演练通过，学习数据及登录保护检查通过，演练环境已清理。');
      console.log('演练记录 ' + join(work, 'drill-' + drill.drillId + '.json'));
    }
  } else if (action === 'backup') {
    await latestBackup(root);
    const partial = (await readdir(root).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error)))
      .filter(name => name.endsWith('.partial') && uuidPattern.test(name.slice(0, -8)));
    requireThat(partial.length <= 1, 'MULTIPLE_PARTIAL_BACKUPS_REVIEW_REQUIRED');
    const result = await createBackup(root, console.log, partial[0]?.slice(0, -8));
    console.log('备份完成，已下载并通过完整校验。');
    console.log('这份备份已支持使用独立恢复密钥换机导入。');
    console.log('保存位置 ' + result.directory);
  } else {
    requireThat(['verify', 'drill', 'portable'].includes(action), 'ACTION_INVALID');
    const latestId = await latestBackup(root);
    requireThat(uuidPattern.test(latestId ?? ''), 'LATEST_BACKUP_INVALID');
    const directory = join(root, latestId);
    const completed = JSON.parse(await readFile(join(directory, 'completed.json'), 'utf8'));
    requireThat(completed.status === 'OFF_HOST_VERIFIED' && completed.backupId === latestId, 'BACKUP_NOT_COMPLETED');
    if (action === 'portable') {
      const result = await upgradePortableBackup(directory, root);
      console.log('已有备份已补齐换机恢复凭据。');
      console.log('备份日期 ' + result.backupDateUtc + '，服务版本 ' + result.releaseId + '。');
    } else if (action === 'verify') {
      await verifyPackage(directory, { progress: console.log });
      console.log('最近一次备份完整，且可由当前 Windows 账号解密。');
    } else {
      const result = await restoreDrill(directory, work);
      console.log('隔离恢复完成，数据和登录保护核对通过。演练环境已清理。');
      console.log('演练记录 ' + join(work, 'drill-' + result.drillId + '.json'));
    }
  }
} catch (error) {
  const code = /^[A-Z0-9_.-]+$/.test(error.message ?? '') ? error.message : 'RECOVERY_OPERATION_FAILED';
  const guidance = {
    RECOVERY_KEY_SETUP_REQUIRED: '请先双击“保存恢复密钥”，完成后再备份。',
    RECOVERY_MASTER_KEY_MISMATCH: '所选密钥与这份备份不匹配，请选择自己保存的对应密钥文件。',
    RECOVERY_ENVELOPE_AUTHENTICATION_FAILED: '换机凭据验证失败，请检查密钥或改用另一份完整备份。',
    IMPORT_SOURCE_DESTINATION_OVERLAP: '请选择一个独立的导入目标文件夹。',
    SELECT_COMPLETE_BACKUP_DIRECTORY: '请选择名称为备份编号的完整备份文件夹。',
    RECOVERY_KEY_MUST_BE_OUTSIDE_BACKUPS: '请从独立保管位置选择恢复密钥。',
    IMPORT_DESTINATION_CONFLICT: '目标目录已有同编号的不同备份，请选择新的文件夹。',
    IMPORT_DIRECTORY_NOT_OWNED: '所选位置已有其他资料占用工具目录，请选择另一个存放位置。',
    DOCKER_DESKTOP_NOT_READY: '隔离恢复演练需要启动 Docker Desktop。请打开它并使用 Linux 容器环境。'
  };
  if (guidance[code]) console.error(guidance[code]);
  console.error('本次操作未完成，错误编号 ' + code + '。已完成的备份仍可使用。');
  process.exitCode = 1;
}
