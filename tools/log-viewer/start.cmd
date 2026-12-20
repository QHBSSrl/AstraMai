@echo off
chcp 65001 >nul
title ORhythm 日志查看与分析
echo 启动日志站点…
start "" http://127.0.0.1:8790
node "%~dp0server.mjs"