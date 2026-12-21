# Instancia exclusiva para desarrollo Windows. Nunca se conecta al servicio MySQL80.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$server = Join-Path $env:ProgramFiles 'MySQL\MySQL Server 8.0\bin\mysqld.exe'
$local = Join-Path (Get-Location).Path 'data\mysql-local'
$datadir = Join-Path $local 'db'
$init = Join-Path $local 'bootstrap.sql'
$log = Join-Path $local 'mysql.log'
if (!(Test-Path -LiteralPath $server)) {throw 'Se requiere MySQL Server 8.0 local.'}
if (Get-NetTCPConnection -LocalPort 3317 -State Listen -ErrorAction SilentlyContinue) {
 if (Test-Path -LiteralPath (Join-Path $local 'ready')) {Write-Output 'Puerto local 3317 activo.';exit 0}
 throw 'Puerto 3317 ocupado'
}
if (!(Test-Path -LiteralPath $local)) {
 if ((Test-Path .env) -and (Select-String -Path .env -Pattern '^(DATABASE_URL|TEST_DATABASE_URL|MYSQL_URL)=' -Quiet)) {throw 'Ya existe una conexión configurada.'}
 New-Item -ItemType Directory -Path $local | Out-Null
 @'
const fs=require('node:fs');
const password=()=>require('node:crypto').randomBytes(32).toString('hex')+'Aa4';
const root=password(),app=password(),test=password();
const opts={mode:0o600,flag:'wx'};
fs.writeFileSync('data/mysql-local/root.local',root,opts);
const statements=["ALTER USER 'root'@'localhost' IDENTIFIED BY '"+root+"'"];
for(const [name,pass] of [['darkofclans',app],['darkofclanstest',test]]){
 statements.push("CREATE DATABASE "+name+" CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
 "CREATE USER '"+name+"'@'127.0.0.1' IDENTIFIED BY '"+pass+"'",
 "GRANT CREATE,REFERENCES,INDEX,SELECT,INSERT,UPDATE,DELETE ON "+name+".* TO '"+name+"'@'127.0.0.1'");
}
fs.writeFileSync('data/mysql-local/bootstrap.sql',statements.join(';\n')+';\n',opts);
fs.appendFileSync('.env','\nDATABASE_URL=mysql://darkofclans:'+app+'@127.0.0.1:3317/darkofclans\nTEST_DATABASE_URL=mysql://darkofclanstest:'+test+'@127.0.0.1:3317/darkofclanstest\n',{mode:0o600});
'@ | node
 if ($LASTEXITCODE -ne 0) {throw 'Error de configuración'}
 & $server --no-defaults --initialize-insecure "--datadir=$datadir" "--log-error=$log"
 if ($LASTEXITCODE -ne 0) {throw 'No se pudo inicializar MySQL. Consultá mysql.log'}
}
$argsList = @('--no-defaults','--port=3317','--bind-address=127.0.0.1','--mysqlx=OFF','--skip-name-resolve','--innodb-buffer-pool-size=64M','--skip-log-bin',('--datadir="'+$datadir+'"'),('--log-error="'+$log+'"'))
if (Test-Path -LiteralPath $init) {$argsList+=('--init-file="'+$init+'"')}
$process=Start-Process -FilePath $server -ArgumentList $argsList -WindowStyle Hidden -PassThru
for($i=0;$i -lt 30;$i++){
 Start-Sleep -Milliseconds 500
 if($process.HasExited){throw 'Falló el inicio. Consultá el registro local mysql.log.'}
 if(Get-NetTCPConnection -LocalPort 3317 -State Listen -ErrorAction SilentlyContinue){
  node --env-file=.env --input-type=module -e "import mysql from 'mysql2/promise';for(const u of [process.env.DATABASE_URL,process.env.TEST_DATABASE_URL]){const c=await mysql.createConnection(u);await c.end()}"
  if($LASTEXITCODE -ne 0){throw 'Revisá el aprovisionamiento de las cuentas locales.'}
  if(Test-Path -LiteralPath $init){Remove-Item -LiteralPath $init}
  Set-Content -LiteralPath (Join-Path $local 'ready') -Value $process.Id
  Write-Output 'MySQL local listo en 127.0.0.1:3317'
  exit 0
 }
}
throw 'Tiempo de arranque agotado.'
