# 📺 ZSH setup
# Path to your oh-my-zsh installation.
export ZSH="$HOME/.oh-my-zsh"

export CONFIG_HOME="$HOME/.config"
# allows you to use commands in your prompt that are dynamically evaluated each time the prompt is displayed.

# disable oh-my-zsh autoupdate as we are doing it once per day
zstyle ':omz:update' mode disabled
setopt prompt_subst

# making sure that hidden directories and files will be matched
setopt globdots
_comp_options+=(globdots)
# additional completions for zsh must be before sourcing ohmyzsh
fpath+=${ZSH_CUSTOM:-${ZSH:-~/.oh-my-zsh}/custom}/plugins/zsh-completions/src
ZSH_DISABLE_COMPFIX="true"

# You may need to manually set your language environment
export LANG=en_US.UTF-8
export LC_ALL=en_US.UTF-8

#🔑 bindings for autocompletion in prompt
bindkey '^q' autosuggest-execute
bindkey '^w' autosuggest-accept
bindkey '^y' autosuggest-toggle

#🗄️ better history
HISTFILE=~/.zsh_history
HISTSIZE=50000
SAVEHIST=50000
# Append history instead of overwriting
setopt APPEND_HISTORY
# Immediately append commands to the history file
setopt INC_APPEND_HISTORY
# Share history across all sessions
setopt SHARE_HISTORY
# Ignore duplicate commands in the history
setopt HIST_IGNORE_ALL_DUPS
# Remove unnecessary blanks from commands in the history
setopt HIST_REDUCE_BLANKS
# Remove command lines beginning with a space from history
setopt hist_ignore_space
# dont execute Immediately command grabbed from history
setopt HIST_VERIFY

# allows in interactive mode to use # commands
setopt interactivecomments
# allow to do something like this echo 'Don''t'
setopt RC_QUOTES
# Disables the audible beep when list ambiguous completions
setopt NO_LIST_BEEP
# Activates spelling correction for commands.
setopt CORRECT
# sort files in a numerically logical order instead of pure lexicographical
setopt numeric_glob_sort

# automatically pushes old directory on directory stack
setopt autopushd
# make sure that there are no duplication in directory stack
setopt pushdignoredups
# allow to use pushd without argument as going to HOME directory
setopt PUSHD_TO_HOME

# can use ** as grabbing all files in directories recursively
setopt globstarshort

# when symlink is set cd to directory to avoid confusion
setopt chaselinks

#🖥️ zsh settings
ZSH_THEME="spaceship"

#⚠️jira plugins require setup https://github.com/ohmyzsh/ohmyzsh/tree/master/plugins/jira
plugins=(
  direnv              # Directory-based environment variables

  aliases             # General aliases
  common-aliases      # Additional common aliases
  alias-finder        # Discover command aliases
  safe-paste          # Safe pasting of input
  
  aws                 # AWS management
  gpg-agent           # GPG agent support
  mise                # UI enhancements or interaction tweaks
  bun                 # Completions for the mise-managed Bun runtime
  
  fzf-tab             # FZF-based tab completion
  fzf-tab-source      # Source plugins for fzf-tab

  spaceship-vi-mode   # Enhances vi-mode for Spaceship prompt
  vi-mode             # vi-style command editing
)

# enable alias finder for all commands
zstyle ':omz:plugins:alias-finder' autoload yes # disabled by default
zstyle ':omz:plugins:alias-finder' longer yes # disabled by default
zstyle ':omz:plugins:alias-finder' exact yes # disabled by default
zstyle ':omz:plugins:alias-finder' cheaper yes # disabled by default

VI_MODE_SET_CURSOR=true
VI_MODE_RESET_PROMPT_ON_MODE_CHANGE=true
VI_MODE_CURSOR_NORMAL=1
VI_MODE_CURSOR_VISUAL=1
VI_MODE_CURSOR_INSERT=5
VI_MODE_CURSOR_OPPEND=5

#🚀 spaceship settings
SPACESHIP_TIME_SHOW=true
SPACESHIP_EXIT_CODE_SHOW=true
SPACESHIP_GIT_BRANCH_ASYNC=true
SPACESHIP_ASYNC=true
SPACESHIP_PROMPT_ASYNC=true
export RPS1="%{$reset_color%}"

# must be before oh-my-zsh init
source $CONFIG_HOME/zsh/fzf.zsh

# 🚀 load ohmyzsh setting
source $ZSH/oh-my-zsh.sh
# this bindkey myst be after oh-my-zsh otherwise it will be overwritten
bindkey '^e' fzf-cd-widget

# setting vi mode 
spaceship add --before char vi_mode
SPACESHIP_VI_MODE_COLOR="magenta"
SPACESHIP_VI_MODE_NORMAL="󰛐 "
SPACESHIP_VI_MODE_INSERT="󰷢 "

spaceship_fitness() {
    local result
    result="$(fitness-track statusline 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g;
  s/%/%%/g')"
    [[ -z "$result " ]] && return
    spaceship::section --color 13 "$result "
  }

spaceship add --after time fitness
# make sure that pygmentize is not used by any alias
alias_p="P"
unalias $alias_p

#🗒️ source aliases 
source $CONFIG_HOME/zsh/alias.zsh

#📝 Preferred editor for local and remote sessions
 if [[ -n $SSH_CONNECTION ]]; then
   export EDITOR='vim'
 else
   export EDITOR='nvim'
 fi

#🐱 Set up theme Catpuccin
source $CONFIG_HOME/zsh/themes/catppuccin_macchiato-zsh-syntax-highlighting.zsh
export EZA_COLORS="catppuccin"

# make bitwarden ssh agent available before auto-update hooks run
if [[ -S "$HOME/.bitwarden-ssh-agent.sock" ]]; then
    export SSH_AUTH_SOCK="$HOME/.bitwarden-ssh-agent.sock"
fi

#🍻 Finish the required first-shell setup before running maintenance.
source $CONFIG_HOME/scripts/setUpCITools.sh

# Skip updates until every required setup phase has created the success sentinel.
# Require terminal input and output so the prompt can be seen and answered.
if [[ -f "$HOME/.isCISetUpRun" && -t 0 && -t 1 ]]; then
    # Run maintenance in a child process so failures cannot abort or pollute zsh startup.
    if ! "$CONFIG_HOME/scripts/update_packages.sh"; then
        print -u2 "Package update check failed; continuing zsh startup."
    fi
fi

#🎖️ Command used in command line
source $CONFIG_HOME/zsh/command.zsh

# Keep pnpm-installed global commands available without shadowing mise's pnpm.
export PNPM_HOME="${PNPM_HOME:-$HOME/Library/pnpm}"
case ":$PATH:" in
  *":$PNPM_HOME/bin:"*) ;;
  *) export PATH="$PATH:$PNPM_HOME/bin" ;;
esac

# make sure that special-dirs like './' or '../' are not listed in completion
zstyle ':completion:*' special-dirs false

#🗣️ autosuggestions setup to not suggest big buffers
export ZSH_AUTOSUGGEST_BUFFER_MAX_SIZE=20
# ripgrep config 
export RIPGREP_CONFIG_PATH="$HOME/.config/ripgrep/config"
#📢 zsh autosuggestions
source "${HOMEBREW_PREFIX:-/opt/homebrew}/share/zsh-autosuggestions/zsh-autosuggestions.zsh"
# make sure that spaceship prompt is refreshed
eval "$(zoxide init zsh)"

# fix for not fzf binded to history, conflict with other plugins
bindkey '^R' fzf-history-widget

function zle-keymap-select() {
  # Call the spaceship functionality
  spaceship::core::refresh_section "vi_mode"
  
  # Original functionality - ensure it's sourced first
  typeset -g VI_KEYMAP=$KEYMAP

  if _vi-mode-should-reset-prompt; then
    zle reset-prompt
  fi
  
  zle -R
  _vi-mode-set-cursor-shape-for-keymap "${VI_KEYMAP}"
}

# Bind the combined function
zle -N zle-keymap-select

# Use the structured attention launcher for new interactive Codex sessions in tmux.
if [[ -n ${TMUX_PANE:-} && -x "$CONFIG_HOME/tmux/scripts/bin/codex" ]]; then
    case "$PATH" in
        "$CONFIG_HOME/tmux/scripts/bin:"*) ;;
        *) export PATH="$CONFIG_HOME/tmux/scripts/bin:$PATH" ;;
    esac
fi
