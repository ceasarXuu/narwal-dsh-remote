# 复用并优化自 Astropath 原生 Shell 补全与智能命名/状态集成（不改写用户任何 rc 文件）。
_narwal_b64() {
  printf '%s' "$1" | command -p base64 | command -p tr -d '\r\n'
}

_narwal_title() {
  setopt localoptions nopromptsubst
  DISABLE_AUTO_TITLE=true
  [[ -z ${INSIDE_EMACS:-} || $INSIDE_EMACS == vterm ]] || return
  local title="%25<..<$1"
  print -Pn "\e]0;${title:q}\a"
}

_narwal_ready() {
  [[ -z ${_narwal_boot_ready:-} ]] || return 0
  typeset -g _narwal_boot_ready=1
  printf '\033]777;narwal;boot_ready;%s\a' "$(_narwal_b64 "${ZSH_NAME:-zsh}")"
}

_narwal_start() {
  typeset -g _narwal_command="$1"
  printf '\033]777;narwal;command_start;%s;%s\a' "$(_narwal_b64 "$1")" "$(_narwal_b64 "$2")"
}

_narwal_finish() {
  [[ -z ${_narwal_command:-} ]] || printf '\033]777;narwal;command_finish\a'
  unset _narwal_command
  printf '\033]777;narwal;cwd;%s;%s\a' "$(_narwal_b64 "$PWD")" "$(_narwal_b64 "$HOME")"
  _narwal_ready
}

_narwal_completion_init() {
  [[ -z ${_narwal_completion_initialized:-} ]] || return
  typeset -g _narwal_completion_initialized=1
  if (( ! $+functions[compdef] )); then
    autoload -Uz compinit
    compinit -i || return
  fi
  zmodload zsh/complist 2>/dev/null || true
  zstyle ':completion:*' menu select
  bindkey '^I' menu-complete
  if (( ! $+functions[_zsh_autosuggest_start] )); then
    local plugin="${NARWAL_SHELL_INTEGRATION:-${${(%):-%x}:A:h}}/vendor/zsh-autosuggestions/zsh-autosuggestions.zsh"
    [[ -r $plugin ]] || return
    (( $+ZSH_AUTOSUGGEST_STRATEGY )) || typeset -ga ZSH_AUTOSUGGEST_STRATEGY=(history completion)
    builtin source "$plugin" || return
  fi
  _zsh_autosuggest_start
  export NARWAL_SHELL_COMPLETION_PROVIDER=zsh-autosuggestions
}

_narwal_precmd() {
  _narwal_completion_init || true
  _narwal_finish
  [[ ${WARP_DISABLE_AUTO_TITLE:-} != true ]] || return
  if [[ -z ${SSH_TTY:-}${SSH_CONNECTION:-} ]]; then
    _narwal_title '%~'
  else
    _narwal_title '%m:%~'
  fi
}

_narwal_preexec() {
  emulate -L zsh
  setopt extended_glob
  local resolved=$1 executable agent word job_id spec
  local -a words=("${(z)2}")
  if [[ $words[1] == fg ]]; then
    spec=${words[2]#%}
    case $spec in
      <->) job_id=$spec ;;
      ''|%|+) job_id=${(k)jobstates[(r)*:+:*]} ;;
      -) job_id=${(k)jobstates[(r)*:-:*]} ;;
      [?]*) job_id=${(k)jobtexts[(r)*${(Q)spec}*]} ;;
      *) job_id=${(k)jobtexts[(r)${(Q)spec}*]} ;;
    esac
    if [[ -n ${jobtexts[$job_id]} ]]; then
      resolved=${jobtexts[$job_id]}
      words=("${(z)resolved}")
    fi
  fi
  executable=${resolved[(wr)^(*=*|sudo|ssh|mosh|rake|-*)]}
  for word in "${words[@]}"; do
    word=${(Q)word}
    [[ $word =~ '^[a-zA-Z_][a-zA-Z0-9_]*=' ]] || { agent=$word; break; }
  done
  _narwal_start "$1" "$agent"
  [[ ${WARP_DISABLE_AUTO_TITLE:-} != true ]] || return
  [[ -n $executable ]] && _narwal_title "${executable:gs/%/%%}"
}

typeset -ga precmd_functions preexec_functions
precmd_functions+=(_narwal_precmd)
preexec_functions+=(_narwal_preexec)
