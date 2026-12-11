if [[ -n ${NARWAL_ZDOTDIR+x} ]]; then
  export ZDOTDIR=$NARWAL_ZDOTDIR
else
  unset ZDOTDIR
fi
unset NARWAL_ZDOTDIR
if [[ -n ${TTY:-} && -w $TTY ]]; then
  export NARWAL_PTY_TTY=$TTY
  export ASTROPATH_PTY_TTY=$TTY
fi
[[ ! -r ${ZDOTDIR-$HOME}/.zshenv ]] || builtin source "${ZDOTDIR-$HOME}/.zshenv"
[[ ! -o interactive ]] || builtin source "$NARWAL_SHELL_INTEGRATION/completion.zsh"
