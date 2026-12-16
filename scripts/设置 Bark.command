#!/bin/zsh -f
set -eu
umask 077
folder="$HOME/.config/dsh-remote"
keyfile="$folder/bark.key"
print 'DSH 私网版 · Bark 通知设置'
print '将只向 api.day.app 发送设备密钥和状态，不发送会话标题、正文或链接。'
print '输入 off 关闭通知。要启用或更换密钥，请粘贴 Bark 设备 Key（不要粘贴网址）。'
read -rs 'secret?密钥（隐藏输入，回车确认）：'
print
[[ -n $secret ]] || { print '未做更改。'; exit 0; }
[[ ! -L "$folder" && ! -L "$keyfile" ]] || { print '配置路径不能是符号链接。'; exit 1; }
if [[ $secret == off ]]; then
  if [[ -f "$keyfile" && ${keyfile:A} == "$HOME/.config/dsh-remote/bark.key" ]]; then
    /bin/rm -- "$keyfile"
  elif [[ -e "$keyfile" ]]; then print '请核对配置路径。'; exit 1; fi
  print '已关闭 Bark 通知。'; exit 0
fi
[[ ${#secret} -le 256 && "$secret" =~ '^[A-Za-z0-9_-]+$' ]] || { print '密钥格式无效，未保存。'; exit 1; }
print '正在发送一条测试通知，成功后才会保存密钥。'
if ! print -rn -- '{"device_key":"'"$secret"'","title":"DSH","body":"手机通知已连接"}' | /usr/bin/curl -q -fsS --max-time 10 -H 'Content-Type: application/json' --data-binary @- https://api.day.app/push | /usr/bin/plutil -extract code raw -o - - | /usr/bin/grep -qx 200; then
  print 'Bark 未确认发送，未更改原设置。'; exit 1
fi
/bin/mkdir -p "$folder"
[[ -O "$folder" && ${folder:A} == "$HOME/.config/dsh-remote" ]] || exit 1
/bin/chmod 700 "$folder"
tmp=$(/usr/bin/mktemp "$folder/.key.XXXXXXXX")
[[ ${tmp:A} == "$folder"/.key.* && ${keyfile:A} == "$HOME/.config/dsh-remote/bark.key" ]] || exit 1
print -r -- "$secret" >| "$tmp"
/bin/chmod 600 "$tmp"
/bin/mv -f "$tmp" "$keyfile"
unset secret
print '测试消息已提交，密钥已保存在本机。无需重启 DSH。'
