import sys

from stockcat.cli import main as cli_main


def main(argv=None):
    return cli_main(argv)


if __name__ == "__main__":
    sys.exit(main())