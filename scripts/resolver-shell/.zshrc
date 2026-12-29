# Resolver-only shell setup; preserve existing user configuration.
[[ -r /Users/ricalei/.zshrc ]] && source /Users/ricalei/.zshrc
if [[ -n ${MOE_RESOLVER_NODE_BIN:-} ]]; then
  export PATH="$MOE_RESOLVER_NODE_BIN:$PATH"
fi
