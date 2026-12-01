"""CLI entrypoint registering all `sspsygene` Click subcommands."""

from processing.click import (
    data_sync_cmds as _data_sync_cmds,  # noqa: F401
)
from processing.click import (
    db_cmds as _db_cmds,  # noqa: F401
)
from processing.click import (
    deploy_cmds as _deploy_cmds,  # noqa: F401
)
from processing.click import (
    llm_cmds as _llm_cmds,  # noqa: F401
)
from processing.click.common import cli as cli
from processing.click.common import echo_sspsygene_env as _echo_sspsygene_env  # noqa: F401
