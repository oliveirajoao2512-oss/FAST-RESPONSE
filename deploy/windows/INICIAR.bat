@echo off
chcp 65001 >nul
title Fast Response
rem Sobe o Fast Response neste computador e cria um link publico gratis (Cloudflare Quick Tunnel).
rem Requisitos: Node.js 22 LTS instalado (nodejs.org) e o arquivo .env na pasta principal do projeto.
cd /d "%~dp0..\.."

where node >nul 2>nul || (echo [ERRO] Instale o Node.js 22 LTS em https://nodejs.org e rode de novo. & pause & exit /b 1)
if not exist ".env" (echo [ERRO] Falta o arquivo .env na pasta principal. Veja deploy\windows\config.env.exemplo & pause & exit /b 1)

if not exist "cloudflared.exe" (
  echo Baixando o cloudflared ^(link publico^)...
  curl -L -o cloudflared.exe https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe || (echo [ERRO] Falha ao baixar o cloudflared. & pause & exit /b 1)
)

if not exist "server\dist\index.js" (
  echo Instalando e compilando ^(so na primeira vez, alguns minutos^)...
  call npm ci --ignore-scripts || (pause & exit /b 1)
  call npm run build || (pause & exit /b 1)
)

echo Iniciando o servidor...
start "Fast Response - servidor" /D "%cd%\server" cmd /k "set NODE_ENV=production&& node dist/index.js"
timeout /t 8 /nobreak >nul

echo.
echo ==========================================================================
echo  O link publico aparece abaixo, numa linha  https://....trycloudflare.com
echo  Mande esse link para o pessoal. NAO feche esta janela nem a do servidor.
echo ==========================================================================
cloudflared.exe tunnel --no-autoupdate --url http://localhost:3000
pause
